const test = require('node:test');
const assert = require('node:assert/strict');
const nodeCrypto = require('node:crypto');
const { loadTs } = require('./helpers/loadEntryStore.cjs');

/** Minimal HTML DOMParser stand-in for testing pure ArticleExtractor in Node without jsdom. */
function createMiniDomParser() {
  const VOID = new Set(['img', 'br', 'hr', 'meta', 'link', 'input']);
  const Node = { ELEMENT_NODE: 1, TEXT_NODE: 3 };

  class MiniNode {
    constructor(nodeType) {
      this.nodeType = nodeType;
      this.parentNode = null;
      this.childNodes = [];
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.childNodes.indexOf(this);
      if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
      this.parentNode = null;
    }
  }

  class MiniText extends MiniNode {
    constructor(text) {
      super(Node.TEXT_NODE);
      this.textContent = text;
    }
  }

  class MiniElement extends MiniNode {
    constructor(tag, attrs = {}) {
      super(Node.ELEMENT_NODE);
      this.tagName = tag.toUpperCase();
      this.attrs = new Map(Object.entries(attrs).map(([k, v]) => [k.toLowerCase(), v]));
    }
    get id() { return this.attrs.get('id') || ''; }
    get className() { return this.attrs.get('class') || ''; }
    get children() { return this.childNodes.filter((n) => n.nodeType === Node.ELEMENT_NODE); }
    get textContent() { return this.childNodes.map((n) => n.textContent).join(''); }
    getAttribute(name) { const v = this.attrs.get(name.toLowerCase()); return v === undefined ? null : v; }
    setAttribute(name, value) { this.attrs.set(name.toLowerCase(), String(value)); }
    removeAttribute(name) { this.attrs.delete(name.toLowerCase()); }
    matches(selector) {
      return selector.split(',').some((raw) => {
        const s = raw.trim();
        if (!s) return false;
        if (s.startsWith('#')) return this.id === s.slice(1);
        if (s.startsWith('.')) return this.className.split(/\s+/).includes(s.slice(1));
        const attrMatch = s.match(/^([a-z0-9]*)?\[([a-z0-9-]+)(?:="([^"]*)")?\]$/i);
        if (attrMatch) {
          const [, tag, attr, val] = attrMatch;
          if (tag && this.tagName !== tag.toUpperCase()) return false;
          const actual = this.getAttribute(attr);
          return val !== undefined ? actual === val : actual !== null;
        }
        return this.tagName === s.toUpperCase();
      });
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (el) => {
        for (const child of el.children) {
          if (child.matches(selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  }

  function parseHtml(html) {
    const root = new MiniElement('document');
    const stack = [root];
    const tokenRe = /<(\/)?([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>|([^<]+)/g;
    let match;
    while ((match = tokenRe.exec(html)) !== null) {
      const [, closing, tag, attrStr, text] = match;
      const parent = stack[stack.length - 1];
      if (text !== undefined) {
        const tNode = new MiniText(text);
        tNode.parentNode = parent;
        parent.childNodes.push(tNode);
        continue;
      }
      const lower = tag.toLowerCase();
      if (closing) {
        for (let i = stack.length - 1; i > 0; i--) {
          if (stack[i].tagName === lower.toUpperCase()) {
            stack.length = i;
            break;
          }
        }
        continue;
      }
      const attrs = {};
      const attrRe = /([a-zA-Z0-9_-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
      let am;
      while ((am = attrRe.exec(attrStr || '')) !== null) {
        attrs[am[1]] = am[2] ?? am[3] ?? am[4] ?? '';
      }
      const el = new MiniElement(lower, attrs);
      el.parentNode = parent;
      parent.childNodes.push(el);
      if (!VOID.has(lower) && !attrStr.trim().endsWith('/')) {
        stack.push(el);
      }
    }
    const body = root.querySelector('body') || root;
    const titleEl = root.querySelector('title');
    return {
      body,
      title: titleEl ? titleEl.textContent : '',
      querySelector: (sel) => root.querySelector(sel),
      querySelectorAll: (sel) => root.querySelectorAll(sel),
    };
  }

  class DOMParser {
    parseFromString(html) { return parseHtml(html); }
  }
  return { DOMParser, Node, HTMLElement: MiniElement };
}

function loadWechatStack(extra = {}) {
  const notices = [];
  class TFile {
    constructor(path) {
      this.path = path;
      this.name = path.split('/').pop();
      this.basename = this.name.replace(/\.[^.]+$/, '');
    }
  }
  const obsidian = {
    TFile,
    Notice: class { constructor(m) { notices.push(m); } },
    normalizePath: (p) => p.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\//, ''),
  };
  const dom = createMiniDomParser();
  const globals = {
    Buffer,
    URL,
    AbortController,
    AbortSignal,
    ...dom,
    ...extra.globals,
  };
  const types = loadTs('src/wechat/types.ts', {}, globals);
  const crypto = loadTs('src/wechat/crypto.ts', { crypto: nodeCrypto }, globals);
  const transport = loadTs('src/wechat/transport.ts', {
    './http': { isNodeTransportAvailable: () => true },
    './ilink': { getUpdates: async () => ({}), sendTextMessage: async () => {}, notifyStop: async () => {} },
  }, globals);
  const embed = loadTs('src/utils/embed.ts', {}, globals);
  const media = loadTs('src/wechat/media.ts', {
    obsidian,
    './crypto': crypto,
    './ilink': { CDN_BASE_URL: 'https://cdn.example' },
    './silk': { silkToWav: extra.silkToWav ?? (async () => null) },
    './transport': transport,
    './types': types,
    '../utils/embed': embed,
  }, globals);
  const extractor = loadTs('src/wechat/articleExtractor.ts', {}, globals);
  const clipper = loadTs('src/wechat/articleClipper.ts', {
    obsidian,
    './articleExtractor': extractor,
    './media': media,
    './transport': transport,
  }, globals);
  const agentMod = loadTs('src/wechat/agent.ts', {
    '../i18n': { isZhLocale: () => false },
    './articleClipper': clipper,
    './media': media,
    './types': types,
  }, globals);
  const integrationMod = loadTs('src/wechat/wechatPlugin.ts', {
    obsidian,
    '../i18n': { t: (k) => k },
    './agent': agentMod,
    './ilink': { DEFAULT_API_BASE_URL: 'https://ilink.test', SESSION_PAUSE_MS: 60_000, STALE_TOKEN_ERRCODE: -14 },
    './qrLoginModal': { WechatQrLoginModal: class { open() {} } },
    './transport': transport,
  }, globals);
  return { notices, TFile, types, crypto, transport, media, extractor, clipper, agentMod, integrationMod };
}

function makeMemoryVault(TFile) {
  const files = new Map();
  const folders = new Set();
  const adapterFiles = new Map();
  return {
    files,
    folders,
    adapterFiles,
    app: {
      vault: {
        getAbstractFileByPath: (p) => files.get(p) ?? null,
        createFolder: async (p) => { folders.add(p); },
        create: async (p, content) => {
          const f = new TFile(p);
          files.set(p, Object.assign(f, { content }));
          return f;
        },
        createBinary: async (p, ab) => {
          const f = new TFile(p);
          files.set(p, Object.assign(f, { binary: Buffer.from(ab) }));
          return f;
        },
        adapter: {
          exists: async (p) => adapterFiles.has(p),
          read: async (p) => adapterFiles.get(p),
          write: async (p, content) => { adapterFiles.set(p, content); },
          remove: async (p) => { adapterFiles.delete(p); },
        },
      },
      fileManager: {
        getAvailablePathForAttachment: async (name) => `Attachments/${name}`,
      },
    },
  };
}

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const AVIF_HEADER = Buffer.from([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66]);

test('ArticleExtractor strips WeChat furniture, recovers data-src images, rejects verification walls, and formats frontmatter', () => {
  const { extractor } = loadWechatStack();

  assert.throws(
    () => extractor.extractArticleDocument('<html><body>环境异常，完成验证后即可继续访问</body></html>'),
    /微信拦截/,
  );

  const html = [
    '<html><head>',
    '<meta property="og:title" content="Deep: Modules #1">',
    '<meta property="og:article:author" content="Darin">',
    '<meta property="article:published_time" content="2026-12-10T08:30:00Z">',
    '<script>var huge = "ignored";</script><style>.x{color:red}</style>',
    '</head><body>',
    '<div id="js_content">',
    '<h1>Deep: Modules #1</h1>',
    '<p>Designing deep modules concentrates complexity behind a narrow seam.</p>',
    '<img data-src="https://mmbiz.qpic.cn/p1.png" alt="diagram">',
    '<div class="rich_media_tool_area">点赞在看</div><div id="js_pc_qr_code">微信扫一扫</div>',
    '</div></body></html>',
  ].join('');

  const doc = extractor.extractArticleDocument(html);
  assert.equal(doc.title, 'Deep: Modules #1');
  assert.equal(doc.author, 'Darin');
  assert.ok(doc.publishTime);
  assert.equal(doc.markdown.startsWith('# Deep'), false, 'duplicate leading title heading stripped');
  assert.match(doc.markdown, /concentrates complexity/);
  assert.match(doc.markdown, /!\[diagram\]\(https:\/\/mmbiz\.qpic\.cn\/p1\.png\)/);
  assert.equal(doc.markdown.includes('点赞在看'), false);
  assert.equal(doc.markdown.includes('微信扫一扫'), false);

  const note = extractor.buildArticleNoteMarkdown(doc, 'https://mp.weixin.qq.com/s/demo', doc.markdown, new Date('2026-12-10T09:00:00Z'));
  assert.match(note, /^---\ntitle: "Deep: Modules #1"\nauthor: Darin\nsource: "https:\/\/mp\.weixin\.qq\.com\/s\/demo"/);
});

test('clipWechatArticle uses injected transport, localises valid images, and degrades HTML error images to links', async () => {
  const { TFile, clipper } = loadWechatStack();
  const { app, files } = makeMemoryVault(TFile);

  const html = '<html><head><title>Clip Test</title></head><body><div id="js_content">'
    + '<p>Long enough article paragraph body for clipping validation test.</p>'
    + '<img data-src="https://cdn.example/good.avif" alt="hero">'
    + '<img data-src="https://cdn.example/blocked.png" alt="blocked">'
    + '</div></body></html>';

  const mockTransport = {
    getText: async () => ({ status: 200, text: html }),
    getBuffer: async (url) => (url.includes('good') ? AVIF_HEADER : Buffer.from('<html>403 forbidden</html>')),
  };

  const res = await clipper.clipWechatArticle('https://example.com/post', {
    app,
    articleFolder: 'Articles',
    attachmentFolder: 'Assets',
    localiseImages: true,
    transport: mockTransport,
  });

  assert.equal(res.title, 'Clip Test');
  assert.equal(res.imageCount, 1);
  const noteContent = files.get(res.file.path).content;
  assert.match(noteContent, /!\[hero\]\(Assets\/Article-\d{8}-1\.avif\)/);
  assert.match(noteContent, /\[blocked\]\(https:\/\/cdn\.example\/blocked\.png\)/);
});

test('WechatAgent handles AES media decryption (16-byte + 32-hex), voice gating, intent routing, and undo through WechatMemoSink', async () => {
  const { TFile, types, transport, agentMod } = loadWechatStack();
  const { app, files } = makeMemoryVault(TFile);

  // Unified magic-byte detection handles PNG/AVIF/BMP and rejects HTML
  assert.equal(transport.detectImageFormat(PNG_HEADER), 'png');
  assert.equal(transport.detectImageFormat(AVIF_HEADER), 'avif');
  assert.equal(transport.detectImageFormat(Buffer.from('<html>not image</html>')), null);

  // Encrypt a PNG payload with AES-128-ECB and pass 32-char hex key via base64
  const key = nodeCrypto.randomBytes(16);
  const cipher = nodeCrypto.createCipheriv('aes-128-ecb', key, null);
  const encryptedPng = Buffer.concat([cipher.update(PNG_HEADER), cipher.final()]);
  const hexKeyBase64 = Buffer.from(key.toString('hex'), 'ascii').toString('base64');

  const captured = [];
  const undone = [];
  const sink = {
    app,
    getImageEmbedStyle: () => 'wikilink',
    captureMemo: async (content, opts) => {
      const cap = { filePath: '2026-12-10.md', block: content, opts };
      captured.push(cap);
      return cap;
    },
    undoCapturedMemo: async (cap) => { undone.push(cap); return 'ok'; },
  };

  let fetchedMedia = 0;
  const mockTransport = {
    getText: async () => ({ status: 200, text: '' }),
    getBuffer: async () => { fetchedMedia++; return encryptedPng; },
  };

  const agent = new agentMod.WechatAgent({
    sink,
    wechat: {
      ...types.DEFAULT_WECHAT_SETTINGS,
      saveVoiceAudio: false,
      attachmentFolder: '',
      clipConfirmKeyword: 'clip',
    },
    transport: mockTransport,
  });

  // 1. Trigger word without URL returns usage hint and writes nothing
  const hint = await agent.handle({
    message_type: types.MessageType.USER,
    message_state: types.MessageState.FINISH,
    item_list: [{ type: types.MessageItemType.TEXT, text_item: { text: 'clip' } }],
  });
  assert.match(hint, /Send the trigger word/);
  assert.equal(captured.length, 0);

  // 2. Voice with transcription and saveVoiceAudio=false skips CDN download
  const voiceReply = await agent.handle({
    message_type: types.MessageType.USER,
    message_state: types.MessageState.FINISH,
    item_list: [{ type: types.MessageItemType.VOICE, voice_item: { text: 'Voice transcript', media: { encrypt_query_param: 'v1' } } }],
  });
  assert.match(voiceReply, /Saved/);
  assert.equal(fetchedMedia, 0);
  assert.equal(captured[0].block, 'Voice transcript');

  // 3. Encrypted image downloads via transport, decrypts, and stores through app.fileManager
  const imgReply = await agent.handle({
    message_type: types.MessageType.USER,
    message_state: types.MessageState.FINISH,
    create_time_ms: Date.UTC(2026, 11, 10, 10, 0, 0),
    item_list: [{
      type: types.MessageItemType.IMAGE,
      image_item: { media: { encrypt_query_param: 'p1', aes_key: hexKeyBase64 } },
    }],
  });
  assert.match(imgReply, /Saved/);
  assert.equal(fetchedMedia, 1);
  assert.ok([...files.keys()].some((p) => p.startsWith('Attachments/WeChat-') && p.endsWith('.png')));

  // 4. Undo removes the last captured memo cleanly
  const undoReply = await agent.handle({
    message_type: types.MessageType.USER,
    message_state: types.MessageState.FINISH,
    item_list: [{ type: types.MessageItemType.TEXT, text_item: { text: 'undo' } }],
  });
  assert.match(undoReply, /removed/);
  assert.equal(undone.length, 1);
});

test('WechatIntegration persists cursor, dispatches replies, and pauses on -14 stale token via MockWechatTransport', async () => {
  const { notices, TFile, types, integrationMod } = loadWechatStack();
  const { app, adapterFiles } = makeMemoryVault(TFile);

  const sentReplies = [];
  const captured = [];
  let pollCount = 0;
  let sleeps = 0;

  let integration;
  const mockTransport = {
    isAvailable: () => true,
    getUpdates: async ({ getUpdatesBuf }) => {
      pollCount++;
      if (pollCount === 1) {
        return {
          ret: 0,
          get_updates_buf: 'cursor-2',
          msgs: [{
            from_user_id: 'user-1',
            context_token: 'ctx-1',
            message_type: types.MessageType.USER,
            message_state: types.MessageState.FINISH,
            item_list: [{ type: types.MessageItemType.TEXT, text_item: { text: 'Hello from WeChat' } }],
          }],
        };
      }
      assert.equal(getUpdatesBuf, 'cursor-2');
      return { errcode: -14 };
    },
    sendTextMessage: async (opts) => { sentReplies.push(opts); },
    notifyStop: async () => {},
    getText: async () => ({ status: 200, text: '' }),
    getBuffer: async () => Buffer.alloc(0),
  };

  const mockPlugin = {
    app,
    manifest: { version: '1.0.1', dir: '.obsidian/plugins/justwrite-view' },
    settings: {
      imageEmbedStyle: 'wikilink',
      wechat: { ...types.DEFAULT_WECHAT_SETTINGS, botToken: 'tok-1', baseUrl: 'https://ilink.test' },
    },
    coordinator: {
      captureMemo: async (content) => { const c = { filePath: '2026-12-10.md', content }; captured.push(c); return c; },
      undoCapturedMemo: async () => 'ok',
    },
  };

  let now = 1_000_000;
  integration = new integrationMod.WechatIntegration(mockPlugin, {
    transport: mockTransport,
    now: () => now,
    sleep: async () => {
      sleeps++;
      await integration.stop();
    },
  });

  await integration.start();
  for (let i = 0; i < 15 && integration.isRunning; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }

  assert.equal(captured.length, 1);
  assert.equal(captured[0].content, 'Hello from WeChat');
  assert.equal(sentReplies.length, 1);
  assert.equal(sentReplies[0].to, 'user-1');
  assert.equal(sentReplies[0].contextToken, 'ctx-1');
  assert.equal(JSON.parse(adapterFiles.get('.obsidian/plugins/justwrite-view/wechat-state.json')).getUpdatesBuf, 'cursor-2');
  assert.ok(notices.includes('notices.wechatTokenStale'));
  assert.equal(sleeps, 1);
});

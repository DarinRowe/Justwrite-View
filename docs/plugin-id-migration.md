# Plugin ID migration — 0.5.3-memo.5

The plugin manifest ID, installation folder, command namespace and release archive folder now use `justwrite-view`. The display name remains `Justwrite-View`. The source repository path is unchanged.

`src/settings/legacyMigration.ts` imports settings from the previous `memos-view` folder only when the new settings file does not exist. It saves the complete parsed old object, including unknown settings, and preserves the old file. An existing new settings object, including `{}`, wins. Invalid settings and failed writes are reported rather than replaced with defaults. Custom Obsidian configuration directories are supported. WeChat receive/deduplication state is copied before imported credentials can start the receiver, and existing new receive state is preserved.

The `memos-view` and `memos-view-sidebar` **view types** deliberately remain unchanged. They are workspace compatibility keys, not the plugin ID. Existing saved tabs, sidebar layouts and bound-file state can therefore reopen under the new plugin. The old and new plugin must not run together because they register the same view types.

Commands use `justwrite-view:<command>`. The explicit vault migration copies any old custom hotkey bindings to the corresponding new command IDs without overwriting bindings already configured for new IDs. Old bindings may remain in the hotkey file for rollback; only the new plugin runs. References in user-authored command links/integrations may require updating their prefix manually; migration does not rewrite Markdown.

## Verified installation

Both the trial vault and production vault were migrated. Settings matched the complete old JSON object. The old plugin was persistently disabled, the new one persistently enabled, and the obsolete installation directory removed only after validating its backup outside the plugin directory. Runtime drafts, filters and disclosure state were restored. The installer loads/recreates actual leaves after old-plugin unload rather than reusing destroyed leaf objects, and explicitly flushes the plugin enablement configuration before checking disk state.

All 14 historical memos were checked for complete body/date/time. All 177 production memo/Journal Markdown files retained their hashes; vault file paths, sizes and modification times were unchanged. Trial acceptance covered create, external modify, rename out/back, delete, editor open/cancel and heatmap previews. Reloading the new plugin works with the old installation directory absent. No memo or attachment migration is needed.

Build, targeted lint and all 36 tests/checks passed, including nine settings migration cases. Configuration, old installation and draft backups are stored with the task's private migration receipt, outside the vault plugin directory. Secrets and personal memo text are not included in this document.

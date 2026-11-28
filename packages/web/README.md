# hitmeup web UI

Use Bun 1.4.5 on the build machine. From this directory run `bun test` for the web contracts. `bun run build` compiles browser modules and copies the shell, stylesheets and fonts into `dist/work`. Write new browser modules in TypeScript under `assets/work` and import them by their public `.mjs` name. The asset compiler uses only Bun's built-in modules.

For development, run `bun run watch` here. Start the server once with `hmud serve --web-assets /absolute/path/to/dist/work` and reload the open page after an edit. Use a directory reserved for compiled public assets.

The server gives the compiled files of `dist/work` here when its config names no `web_assets` directory, so run `bun run build` once after a change to `assets/work`.

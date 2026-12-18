# context-aug

View and edit the context Claude Code sends to the model.

- `plugins/context-aug/`: Claude Code plugin (this repo is its marketplace).
- `ui/`: local web UI, Node 18+, no dependencies.

```
npm start -- "<project>"     # http://localhost:4310
npm test
npm run release
```

After a release, where Claude Code runs: `claude plugin marketplace update context-aug`, then `claude plugin update context-aug@context-aug`, then restart Claude Code.

File format: [docs/FORMAT.md](docs/FORMAT.md). MIT.

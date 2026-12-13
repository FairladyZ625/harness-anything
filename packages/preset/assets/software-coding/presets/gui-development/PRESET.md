---
schema: preset-document/v1
description: Connect GUI implementation tasks to shared components and hidden Electron acceptance.
whenToUse: Use when implementing or changing Harness Anything GUI pages or shared interactions.
---

# GUI Development

Adds a GUI worker flow referencing the repository’s harness-gui skill and live component catalog, and requires a passing `live-acceptance-proof` completion witness at submission. Run the live GUI/CLI acceptance flow outside headless PR CI and include `artifacts/live-proof-manifest.json` with its proof artifacts. The task plan defines the product outcome; the skill supplies shared layout and interaction contracts.

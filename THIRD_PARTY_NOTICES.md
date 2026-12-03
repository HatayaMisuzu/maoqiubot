# Third-party notices

## CC Switch (Legacy Migration & Historical Attribution)

Previous desktop releases bundled CC Switch v4.0.43 (`754fed72d428c66c1e6ed45f38601ac25ded90c6`) as `agent-manager.exe`.
Current releases replace the standalone binary with native built-in Agent Model Management (`server/agent-models/` and `web-demo/agent-management.js`), while retaining read-only `cc-switch.db` migration and historical DSH usage log compatibility. No CC Switch binary is bundled in desktop packages.

- Upstream Source: https://github.com/farion1231/cc-switch/tree/754fed72d428c66c1e6ed45f38601ac25ded90c6
- License: MIT (`Copyright (c) 2025 Jason Young`)
- Retained upstream license copy: `vendor/cc-switch/LICENSE`

## Production & Desktop Runtime Dependencies

All packaged releases include the desktop runtime and production dependencies listed below alongside their license files in `node_modules`.

| Package | Version | License | Copyright / Source |
| --- | --- | --- | --- |
| `@modelcontextprotocol/client` | 2.4.0 | Apache-2.0 | https://github.com/modelcontextprotocol/typescript-sdk |
| `@mozilla/readability` | 0.6.0 | Apache-2.0 | Copyright (c) 2010 Arc90 Inc — https://github.com/mozilla/readability |
| `@playwright/mcp` | 0.0.86 | Apache-2.0 | Microsoft — https://github.com/microsoft/playwright-mcp |
| `ajv` | 8.20.0 | MIT | Copyright (c) 2015-2021 Evgeny Poberezkin — https://ajv.js.org |
| `fflate` | 0.8.3 | MIT | Copyright (c) 2026 Arjun Barrett — https://101arrowz.github.io/fflate |
| `ipaddr.js` | 2.5.0 | MIT | Copyright (C) 2011-2017 whitequark — https://github.com/whitequark/ipaddr.js |
| `linkedom` | 0.18.15 | ISC | Copyright (c) 2021, Andrea Giammarchi, @WebReflection — https://github.com/WebReflection/linkedom |
| `markdown-it` | 15.0.3 | MIT | Copyright (c) 2014 Vitaly Puzrin, Alex Kocharin — https://github.com/markdown-it/markdown-it/tree/15.0.3 |
| `robots-parser` | 3.1.2 | MIT | Copyright (c) 2014 Sam Clarke — https://github.com/samclarke/robots-parser |
| `undici` | 7.30.2 | MIT | Node.js contributors — https://github.com/nodejs/undici |
| `ws` | 8.23.1 | MIT | Copyright (c) 2011 Einar Otto Stangvik; 2013 Arnout Kazemier & contributors; 2016 Luigi Pinca & contributors — https://github.com/websockets/ws |
| `yaml` | 2.9.1 | ISC | Copyright Eemeli Aro — https://github.com/eemeli/yaml |
| `electron` | 45.5.0 | MIT | Copyright (c) Electron contributors & GitHub Inc. — https://github.com/electron/electron |

## markdown-it (Offline Browser Bundle)

The workbench serves the offline browser bundle from `markdown-it` 15.0.3 (MIT) at `web-demo/vendor/markdown-it.min.js`.
The packaged runtime includes this package and its dependencies with their license files.
Source: https://github.com/markdown-it/markdown-it/tree/15.0.3

## Orca

Source: https://github.com/stablyai/orca/tree/baf50e624fc7616e01942220c2d57c05304d7fdb

`connector/keyed-serialized-operations.ts`

```text
MIT License

Copyright (c) 2026 Lovecast Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

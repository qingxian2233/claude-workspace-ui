# Third-party notices

The following built browser assets are included under their upstream MIT licenses. Full license texts are preserved in `licenses/`.

| Package | Version | License file |
|---|---:|---|
| `@xterm/xterm` | 6.0.0 | `licenses/xterm-LICENSE.txt` |
| `@xterm/addon-fit` | 0.11.0 | `licenses/addon-fit-LICENSE.txt` |
| `@xterm/addon-web-links` | 0.12.0 | `licenses/addon-web-links-LICENSE.txt` |
| `node-pty` | 1.1.0 | MIT, installed in the runtime image |
| `ws` | 8.22.0 | MIT, installed in the runtime image |

The production container installs `node-pty` and `ws` from the npm registry; their upstream packages and license files are included in the generated image's `node_modules` directory and are not copied into this repository. The Docker image separately downloads the official `@anthropic-ai/claude-code` CLI package during build; its license and service terms are governed by Anthropic and npm's upstream package metadata.

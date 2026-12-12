# @askif/anthropic

## 0.1.0

### Minor Changes

- c587963: Initial release of `@askif/anthropic`: a backend for Anthropic's Messages API (Claude). Probabilities come back as JSON through structured outputs (`output_config.format`, the default) or, with `structuredOutput: "tool"`, as the input of one strict tool. Images are sent as image blocks, and `imageUrl()` images are passed as URLs when talking to Anthropic itself. Not yet verified against the live API.

### Patch Changes

- Updated dependencies [7e859b7]
- Updated dependencies [338f60f]
- Updated dependencies [fa809c2]
- Updated dependencies [ec47497]
- Updated dependencies [5ff45fc]
- Updated dependencies [1678f98]
- Updated dependencies [ed52e63]
  - askif@0.3.0

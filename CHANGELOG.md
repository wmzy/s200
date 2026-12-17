# Changelog

## [0.4.3](https://github.com/wmzy/s200/compare/v0.4.2...v0.4.3) (2026-12-17)

### Bug Fixes

* harden rate-limit keying, HMAC cache, jwt expiry, proxy headers ([33291e5](https://github.com/wmzy/s200/commit/33291e5a270cf5e585f5d3fe07aecafa9f23318a))
* RFC-correct jwtAuth 401s, mcp Host authority, cache ttl anchor; share drain/range/entropy helpers ([262fdca](https://github.com/wmzy/s200/commit/262fdca74377265eef53495cc53488a4ec4b7ce7))

## [0.4.2](https://github.com/wmzy/s200/compare/v0.4.1...v0.4.2) (2026-10-31)


### Bug Fixes

* seal upstream error leaks, unify gates, mirror codegen bare-200 ([b9bc092](https://github.com/wmzy/s200/commit/b9bc0921c9efa35fc33556860178871b5ed067f0))

## [0.4.1](https://github.com/wmzy/s200/compare/v0.4.0...v0.4.1) (2026-10-26)


### Bug Fixes

* **release:** upgrade npm for OIDC trusted publishing, run semantic-release via pnpm exec ([1df4395](https://github.com/wmzy/s200/commit/1df4395d83f5847dbd9b88e9bfa814934218edb3))
* unpin semantic-release so release uses npx-resolved version ([d06e8fe](https://github.com/wmzy/s200/commit/d06e8fe4e8d7b11bc1a75dfe268a879db8aec314))

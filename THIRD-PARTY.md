# third-party notices

llmchat itself is distributed under AGPL-3.0-or-later; see `LICENSE`.
The VM helper sources in `tools/vm/` are MIT-licensed; see `LICENSE-MIT`.
Build inputs under `tools/vm/` are not shipped in the app tarball.

## unkernel

The pinned unkernel SDK and kernel are built from commit
`6a1d57d906d10a1d6b4e31a3ecdf89b8e0e6640e` (including the js and kernel
sync fix from PR #340). The upstream license texts are shipped as
`assets/vm/notices/unkernel-LICENSE`, `assets/vm/notices/unkernel-LICENSE-MIT`
and `assets/vm/notices/unkernel-THIRD-PARTY.md`. The SDK is MIT; the kernel
and other bundled components retain their respective GPL and upstream
licenses. Corresponding source, including patches and build recipes, is published
separately from the app tarball and the rsync deploy. `build-release.sh` creates the
versioned release assets `build/llmchat-<version>-corresponding-source.tar.gz` and
`build/llmchat-<version>-corresponding-source-manifest.json` next to the app tarball.
The app’s `assets/vm/manifest.json` records their byte sizes and SHA-256 hashes;
`release_check.py` hashes the external files again and checks the nested source archive.
Publish both sidecars together with `build/llmchat-<version>.tar.gz` and retain the
`sha256sum` output produced by the release build.

## xterm.js

`@xterm/xterm` 5.5.0 and `@xterm/addon-fit` 0.11.0 are distributed under the MIT
license. Their copyright and permission notices are reproduced below and are
also included in the generated VM notices when the VM assets are built.

### @xterm/xterm 5.5.0

Copyright (c) 2017-2019, The xterm.js authors (https://github.com/xtermjs/xterm.js)
Copyright (c) 2014-2016, SourceLair Private Company (https://www.sourcelair.com)
Copyright (c) 2012-2013, Christopher Jeffrey (https://github.com/chjj/)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.

### @xterm/addon-fit 0.11.0

Copyright (c) 2019, The xterm.js authors (https://github.com/xtermjs/xterm.js)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.

## alpine and other VM components

The reproducible recipe pins Alpine, busybox, Python, pip, virtualenv, nano, bash,
jq, curl, their dependencies, the toolchain and all other guest components. Package-specific
copyright and license texts are collected in `assets/vm/notices/`; the
package list is `assets/vm/notices/packages.tsv`. The corresponding-source
archive contains the exact upstream sources and patches used for the
distributed binaries. No `node_modules/` directory is a substitute for these
notices or source archives.

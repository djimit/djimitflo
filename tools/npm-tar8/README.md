# npm archive compatibility

The production image pins npm 12.0.2 and tar 8.1.2. npm and its bundled dependencies still call tar 7's stream API. The patch adapts those callers to tar 8 during the image build. The build runs an offline pack, install, clean install and diff against a disposable package.

The pacote portion follows [npm/pacote PR 549](https://github.com/npm/pacote/pull/549) at `c8d6f938467e9ead64e68e58a0de114ee3a54219`. The remaining changes adapt npm's tar listing, staged download, libnpmdiff and node-gyp. The original source and notices ship with npm. Remove this patch when the pinned npm release supports tar 8 throughout.

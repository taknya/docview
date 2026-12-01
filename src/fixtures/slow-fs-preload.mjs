// testとローカル検証用：共有ドライブが詰まる様子を再現する。`node --import`で読み込むと、
// 同期のfs呼び出し（readdir・lstat・stat・realpath）が、環境変数 SLOW_FS_MS の間ブロックする。
// worker threadにも引き継がれる。main threadがfsを同期で呼んでいれば、応答が止まるので気づける。
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const delay = Number(process.env.SLOW_FS_MS ?? 0);
if (delay > 0) {
  const gate = new Int32Array(new SharedArrayBuffer(4));
  for (const name of ['readdirSync', 'lstatSync', 'statSync', 'realpathSync']) {
    const original = fs[name];
    const slow = function (...args) {
      Atomics.wait(gate, 0, 0, delay);
      return original.apply(this, args);
    };
    if (name === 'realpathSync') slow.native = original.native;
    fs[name] = slow;
  }
  syncBuiltinESMExports();
}

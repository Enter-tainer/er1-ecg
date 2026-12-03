import { defineConfig, type Plugin } from 'vite';
import { resolve } from 'node:path';
import { createReadStream, promises as fs } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * 两页静态站：index.html（看板）+ upload.html（入库）。
 * Worker 托管在站点根，`/f/*` 与 `/api/*` 都靠同源相对路径访问。
 *
 * DuckDB-WASM 不参与依赖预构建：它自带 worker + .wasm 资源，交给 Vite 当
 * 资源文件处理，预构建会把 worker 路径改坏。
 */

// ---------------------------------------------------------------- 静态 Range 服务

function mimeOf(p: string): string {
  if (p.endsWith('.parquet')) return 'application/vnd.apache.parquet';
  if (p.endsWith('.json')) return 'application/json; charset=utf-8';
  if (p.endsWith('.wasm')) return 'application/wasm';
  if (p.endsWith('.js') || p.endsWith('.mjs')) return 'text/javascript; charset=utf-8';
  return 'application/octet-stream';
}

/**
 * 一个**正确实现 RFC 7233** 的静态文件中间件（带 Range）。
 *
 * 为什么要自己写：Vite 的静态服务（sirv）把**后缀 Range** `bytes=-4` 当成 `0-4` 返回
 * （实测：请求尾 4 字节，回的是 `Content-Range: bytes 0-4/size`）。
 * DuckDB-WASM 读 parquet 正是先 `bytes=-4` 取文件尾的 `PAR1` magic，拿到错数据就报
 * `No magic bytes found at end of file`，整条链路直接死。
 *
 * 这条同样是给 cf-worker 的**规格参考**，`/f/*` 必须支持三种形式：
 *   Closed  `bytes=100-199` → 100 字节
 *   Open    `bytes=100-`    → 100 到结尾
 *   Suffix  `bytes=-100`    → **末尾** 100 字节（最容易漏）
 * 并回 `206 + Content-Range + Accept-Ranges: bytes`；越界回 `416`。
 */
function makeRangeHandler(rootDir: string, urlPrefix: string) {
  return async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const raw = (req.url || '').split('?')[0]!;
    if (!raw.startsWith(urlPrefix)) return next();
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();

    const rel = decodeURIComponent(raw.slice(urlPrefix.length));
    const file = resolve(rootDir, rel);
    if (!file.startsWith(rootDir)) {
      res.statusCode = 403;
      return res.end('forbidden');
    }
    let size: number;
    try {
      const st = await fs.stat(file);
      if (!st.isFile()) throw new Error('not a file');
      size = st.size;
    } catch {
      res.statusCode = 404;
      return res.end('not found');
    }

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', mimeOf(file));
    res.setHeader('Cache-Control', 'no-cache');

    const range = req.headers.range;
    const m = typeof range === 'string' ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null;
    let start = 0;
    let end = size - 1;
    let partial = false;
    if (m) {
      const [, a, b] = m;
      if (a === '' && b === '') {
        res.statusCode = 416;
        res.setHeader('Content-Range', `bytes */${size}`);
        return res.end();
      }
      if (a === '') {
        // Suffix range：末尾 N 字节（sirv 就是在这里错的）
        start = size - Math.min(Number(b), size);
        end = size - 1;
      } else {
        start = Number(a);
        end = b === '' ? size - 1 : Math.min(Number(b), size - 1);
      }
      if (start > end || start >= size) {
        res.statusCode = 416;
        res.setHeader('Content-Range', `bytes */${size}`);
        return res.end();
      }
      partial = true;
    }

    const len = end - start + 1;
    res.statusCode = partial ? 206 : 200;
    res.setHeader('Content-Length', String(len));
    if (partial) res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
    if (req.method === 'HEAD') return res.end();
    createReadStream(file, { start, end }).pipe(res);
  };
}

function staticRangePlugin(name: string, rootDir: string, urlPrefix: string): Plugin {
  return {
    name,
    configureServer(server) {
      server.middlewares.use((req, res, next) => void makeRangeHandler(rootDir, urlPrefix)(req, res, next));
    },
    // `vite preview` 也要能跑：验证生产构建时必须能读到同样的本地资源
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => void makeRangeHandler(rootDir, urlPrefix)(req, res, next));
    },
  };
}

/**
 * 开发期的本地数据湖镜像：`/devdata/<R2 键>` ← `cf/web/devdata/`。
 * 等价于线上 Worker 的 `GET /f/<key>`。数据由 `scripts/gen_devdata.py` 生成。
 *
 * 放 `cf/web/devdata/` 而不是 `public/`：那是几十 MB 的镜像，绝不该打进 dist。
 */
const devDataPlugin = () => staticRangePlugin('dev-data-range', resolve(__dirname, 'devdata'), '/devdata/');

/**
 * 开发期的 duckdb `.wasm` 兜底：`/dev-wasm/<file>` ← node_modules 里的副本。
 *
 * 生产**不走**这里：`src/duck.ts` 默认从 `/f/assets/wasm/duckdb-eh.wasm` 取（R2 同源代理），
 * 因为 34 MB 的 wasm 超过 Workers 静态资源的单文件上限（25 MiB）。
 * 本地没把 wasm 传进 R2 时，用 `.env.development` 里的
 * `VITE_DUCKDB_WASM_URL=/dev-wasm/duckdb-eh.wasm` 指到这份本地副本。
 */
const devDuckdbWasmPlugin = () =>
  staticRangePlugin(
    'dev-duckdb-wasm',
    resolve(__dirname, 'node_modules/@duckdb/duckdb-wasm/dist'),
    '/dev-wasm/',
  );

/**
 * 开发期「假 Worker API」—— 只有 `CF_WEB_DEV_API=1` 时启用，用来在没有 Cloudflare 的
 * 情况下**真实跑一遍入库的网络路径**：真 wasm 算出的 6 个 Uint8Array 真的 PUT 出去、
 * commit 真的 POST 出去。它只记录每个对象的**字节数**（不存 body，否则几十 MB 驻留内存），
 * 用来核对「浏览器算出来的 parquet 和 Node 侧实测一致」。
 *
 * 抓取结果： GET /api/_dev/capture     GET /api/_dev/reset
 *
 * 注意：这是**开发脚手架**，不是 Worker 实现 —— 线上永远不会经过这里。
 */
function devApiStub(): Plugin {
  const enabled = process.env.CF_WEB_DEV_API === '1';
  const puts: { key: string; bytes: number; etag: string }[] = [];
  const commits: { rid: string; files: number; record: unknown }[] = [];

  const json = (res: ServerResponse, code: number, body: unknown) => {
    res.statusCode = code;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(body));
  };

  const handler = (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const url = (req.url || '').split('?')[0]!;
    if (!url.startsWith('/api/')) return next();

    if (req.method === 'GET' && url === '/api/_dev/capture') return json(res, 200, { puts, commits });
    if (req.method === 'GET' && url === '/api/_dev/reset') {
      puts.length = 0;
      commits.length = 0;
      return json(res, 200, { ok: true });
    }
    if (req.method === 'GET' && url === '/api/records') {
      // 只要能被 api.ts 识别成「有 Worker」即可；上传页不读 catalog
      return json(res, 200, { records: [], files: [], count: 0, total: 0, limit: 0, offset: 0 });
    }
    if (req.method === 'PUT' && url.startsWith('/api/obj/')) {
      const key = decodeURIComponent(url.slice('/api/obj/'.length));
      let bytes = 0;
      req.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
      });
      req.on('end', () => {
        const etag = `"dev-${bytes.toString(16)}"`;
        puts.push({ key, bytes, etag });
        console.log(`[dev-api] PUT ${key} → ${bytes.toLocaleString()} B`);
        res.statusCode = 200;
        res.setHeader('ETag', etag);
        res.end('ok');
      });
      return;
    }
    if (req.method === 'POST' && /^\/api\/records\/[^/]+\/commit$/.test(url)) {
      const rid = decodeURIComponent(url.split('/')[3] || '');
      let raw = '';
      req.on('data', (c: Buffer) => {
        raw += c.toString('utf8');
      });
      req.on('end', () => {
        try {
          const body = JSON.parse(raw) as { record?: unknown; files?: unknown[] };
          commits.push({ rid, files: body.files?.length ?? 0, record: body.record });
          console.log(`[dev-api] COMMIT ${rid} · ${body.files?.length ?? 0} files`);
          json(res, 200, { ok: true, rid, files: body.files?.length ?? 0 });
        } catch (e) {
          json(res, 400, { error: String(e) });
        }
      });
      return;
    }
    return json(res, 404, { error: 'dev-api: 未实现的路由 ' + url });
  };

  return {
    name: 'dev-api-stub',
    configureServer(server) {
      if (!enabled) return;
      console.log('\x1b[33m[dev-api] 已启用假 Worker API（CF_WEB_DEV_API=1）：PUT 只记字节数，不写任何东西\x1b[0m');
      server.middlewares.use(handler);
    },
    configurePreviewServer(server) {
      if (!enabled) return;
      server.middlewares.use(handler);
    },
  };
}

/**
 * 本地联调：把 `/api/*` 与 `/f/*` 反代到正在跑的 wrangler dev（cf-worker）。
 * 浏览器视角仍是同源，`api.ts` 里那些相对路径一行都不用改 —— 等于提前跑 P4 集成。
 *
 * 用法：`$env:VITE_WORKER_ORIGIN="http://127.0.0.1:8789"; pnpm dev`
 */
function workerProxy() {
  const origin = process.env.VITE_WORKER_ORIGIN;
  if (!origin) return undefined;
  const target = { target: origin, changeOrigin: true };
  return { '/api': target, '/f': target };
}

export default defineConfig({
  build: {
    target: 'es2022',
    rollupOptions: {
      input: {
        dashboard: resolve(__dirname, 'index.html'),
        multiday: resolve(__dirname, 'multiday.html'),
        upload: resolve(__dirname, 'upload.html'),
      },
      output: {
        /**
         * 把两个大库单独切块：应用代码改动时不必让浏览器重新下载图表库。
         * （duckdb-wasm 的主体在 worker 里，这里主要是 echarts + zrender。）
         */
        manualChunks(id: string) {
          if (id.includes('/echarts/') || id.includes('/zrender/')) return 'echarts';
          if (id.includes('duckdb-wasm') || id.includes('apache-arrow')) return 'duckdb';
          return undefined;
        },
      },
    },
  },
  optimizeDeps: {
    exclude: ['@duckdb/duckdb-wasm'],
  },
  worker: {
    format: 'es',
  },
  plugins: [devDataPlugin(), devDuckdbWasmPlugin(), devApiStub()],
  server: {
    port: 5173,
    strictPort: false,
    proxy: workerProxy(),
    watch: {
      // Windows 上原子写（先写 .<name>.<pid>.<uuid>.tmpdir/ 再 rename）会让 chokidar
      // 去 watch 一个马上就被删掉的临时目录，抛 EBUSY 把整个 dev server 干掉。
      // 这不是理论问题：写一个 .ts 文件就能稳定复现。
      ignored: ['**/node_modules/**', '**/dist/**', '**/.*.tmpdir/**', '**/*.tmp'],
    },
  },
  preview: {
    port: 4173,
    proxy: workerProxy(),
  },
});

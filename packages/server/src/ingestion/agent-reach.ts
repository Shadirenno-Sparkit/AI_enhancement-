import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { normalizeUrl } from '@aiapp/shared';
import { config, expandHome } from '../config.js';
import { createLogger } from '../util/logger.js';

const exec = promisify(execFile);
const log = createLogger('agent-reach');

interface ReachSource {
  title: string | null;
  author: string | null;
  text: string;
  language: string | null;
  method: string;
}

export async function readWithAgentReach(
  original: string,
  kind: 'page' | 'caption',
): Promise<ReachSource | null> {
  const { agentReachBin, storagePath } = config();
  if (!agentReachBin) return null;

  const route = reachRoute(original, kind);
  if (!route) return null;
  const { channel, action, target, flags, identity } = route;
  try {
    // Give the CLI its own rate-limit state without exposing operator credentials
    // or browser profiles to a worker servicing multiple accounts.
    const home = path.join(storagePath, 'agent-reach');
    await fs.mkdir(home, { recursive: true, mode: 0o700 });
    const { stdout } = await exec(expandHome(agentReachBin), [
      channel, action, target, ...flags, '--timeout', '15',
    ], {
      cwd: home,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        USERPROFILE: home,
        SystemRoot: process.env.SystemRoot,
        SSL_CERT_FILE: process.env.SSL_CERT_FILE,
        SSL_CERT_DIR: process.env.SSL_CERT_DIR,
        HTTPS_PROXY: process.env.HTTPS_PROXY ?? process.env.https_proxy,
        HTTP_PROXY: process.env.HTTP_PROXY ?? process.env.http_proxy,
        NO_PROXY: process.env.NO_PROXY ?? process.env.no_proxy,
      },
      timeout: 22_000,
      killSignal: 'SIGKILL',
      maxBuffer: 512 * 1024,
      windowsHide: true,
    });
    const result = JSON.parse(stdout) as {
      schema_version?: number;
      ok?: boolean;
      channel?: string;
      action?: string;
      items?: { title?: unknown; author?: unknown; url?: unknown; text?: unknown; raw?: { lang?: unknown } }[];
    } | null;
    if (result?.schema_version !== 1 || result.ok !== true ||
        result.channel !== channel || result.action !== action || !Array.isArray(result.items)) return null;
    const item = result.items[0];
    if (identity && (typeof item?.url !== 'string' || reachRoute(item.url, kind)?.identity !== identity)) return null;
    const sourceText = typeof item?.text === 'string' ? item.text.trim().slice(0, 20_000) : '';
    if (!sourceText) return null;
    return {
      title: typeof item?.title === 'string' ? item.title.slice(0, 500) : null,
      author: typeof item?.author === 'string' ? item.author.slice(0, 200) : null,
      language: typeof item?.raw?.lang === 'string' ? item.raw.lang.slice(0, 40) : null,
      text: sourceText,
      method: `agent-reach:${channel}:${action}`,
    };
  } catch {
    // Upstream diagnostics can contain content from the submitted post.
    log.debug('reader unavailable or returned no content', { channel, action });
    return null;
  }
}

function reachRoute(original: string, kind: 'page' | 'caption'): {
  channel: string;
  action: string;
  target: string;
  flags: string[];
  identity?: string;
} | null {
  let url: URL;
  try {
    url = new URL(original);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return null;
  } catch {
    return null;
  }

  if (kind === 'caption') {
    const video = new URL(normalizeUrl(original));
    const id = video.searchParams.get('v');
    if (video.hostname !== 'www.youtube.com' || video.pathname !== '/watch' || !id ||
        !/^[\w-]{11}$/.test(id)) return null;
    return { channel: 'youtube', action: 'subtitle', target: id, flags: ['--lang', 'en,en-orig'] };
  }

  const { hostname, pathname } = url;
  if (['github.com', 'www.github.com'].includes(hostname) &&
      /^\/[A-Za-z0-9][\w-]*\/[\w.-]+(?:\/(?:issues|pull)\/[1-9]\d*)?\/?$/.test(pathname)) {
    return { channel: 'github', action: 'read', target: `https://github.com${pathname}`,
      flags: ['--backend', 'github-api'] };
  }
  if (['reddit.com', 'www.reddit.com', 'old.reddit.com'].includes(hostname)) {
    const post = pathname.match(/^\/r\/(\w+)\/comments\/([a-z0-9]+)(?:\/|$)/i);
    if (post) {
      return { channel: 'reddit', action: 'read',
        target: `https://www.reddit.com/r/${post[1]}/comments/${post[2]}/`,
        flags: ['--backend', 'public-web'], identity: `reddit:${post[2]!.toLowerCase()}` };
    }
  }
  if (hostname === 'redd.it' && /^\/[a-z0-9]+\/?$/i.test(pathname)) {
    return { channel: 'reddit', action: 'read', target: `https://redd.it${pathname}`,
      flags: ['--backend', 'public-web'], identity: `reddit:${pathname.replace(/\//g, '').toLowerCase()}` };
  }
  if (['linkedin.com', 'www.linkedin.com'].includes(hostname)) {
    const job = pathname.match(/^\/jobs\/view\/(?:[\w-]+-)?(\d+)\/?$/);
    if (job) {
      return { channel: 'linkedin', action: 'read', target: `https://www.linkedin.com/jobs/view/${job[1]}/`,
        flags: ['--backend', 'public-web'], identity: `linkedin:${job[1]}` };
    }
  }
  return null;
}

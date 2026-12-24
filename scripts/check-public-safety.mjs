#!/usr/bin/env node
/**
 * Fail-closed public safety scan.
 *
 * Scans working tree content and git objects for forbidden private/local/sensitive
 * patterns. Exits non-zero on any hit.
 *
 * Usage:
 *   node scripts/check-public-safety.mjs [--root <dir>]
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const S = (b64) => Buffer.from(b64, 'base64').toString('utf8');

// Forbidden content patterns (constructed to avoid self-matching).
const FORBIDDEN_CONTENT = [
    S('amp3'),
    S('QzpcXFVzZXJzXFw='),
    S('T25lRHJpdmU='),
    S('5bu66YCg5bel56iL'),
    S('VGVuY2VudERC'),
    S('6IW+6K6vREI='),
    S('54aK54Os6ZyG'),
    S('5rKD6bKB5Yip5bCU'),
    S('5LyK6I6x5YWL'),
    S('5YWL6I6x5pav5aGU'),
    S('6b6Z54aK'),
    S('6ICB54aK'),
    S('5qC85ouJ6ZyN5bCU'),
    S('6IuN6bOe'),
    S('5rW36Zm1'),
    S('5ZSQ5aCC'),
    S('dGFuZ3Rhbmc='),
    S('Y2xvdWQtem9v'),
    S('ZHJhZ29uLXRyYW5zbGF0b3I='),
    S('ZHJhZ29uLXZvaWNl'),
    S('cHJlc2V0LWRyYWdvbi0='),
    S('6buR6b6Z'),
    S('5pqX57u/6bOe'),
    S('5YGP5q6/'),
];

// Sensitive runtime / credential / session-like patterns.
const SENSITIVE_CONTENT = [
    /(?:api[_-]?key|secret|token|password)\s*[:=]\s*['"][^'"\n]{8,}['"]/i,
    /bearer\s+[a-z0-9._\-]{16,}/i,
    /ghp_[A-Za-z0-9]{20,}/,
    /github_pat_[A-Za-z0-9_]{20,}/,
    /sk-[A-Za-z0-9]{16,}/,
    /AIza[0-9A-Za-z\-_]{20,}/,
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
];

// Forbidden tracked file path patterns (runtime/private artifacts).
const FORBIDDEN_PATH_PATTERNS = [
    /(^|\/)books\/main\.json$/i,
    /(^|\/)books\/.*\.backup-.*\.json$/i,
    /(^|\/)books\/cold-misses\.json$/i,
    /(^|\/)books\/.*\.log$/i,
    /(^|\/)state\/.*\.world\.json$/i,
    /(^|\/)state\/orphan-bak/i,
    /(^|\/)modes\/.*$/i,
    /(^|\/)WORLD\.md$/i,
    /(^|\/)WORLDBOOK\.md$/i,
    /(^|\/)samples\/good-prose\.md$/i,
    /\.sqlite3?$/i,
    /\.db$/i,
    /\.pem$/i,
    /\.key$/i,
];

const SKIP_DIRS = new Set(['.git', 'node_modules']);
const BINARY_EXT = new Set([
    '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.pdf', '.zip', '.gz', '.7z',
    '.exe', '.dll', '.so', '.dylib', '.woff', '.woff2', '.ttf', '.otf',
]);

function parseArgs(argv) {
    const args = { root: process.cwd() };
    for (let i = 2; i < argv.length; i += 1) {
        if (argv[i] === '--root') {
            args.root = resolve(argv[++i] ?? '.');
        } else if (argv[i] === '--help' || argv[i] === '-h') {
            console.log('Usage: node scripts/check-public-safety.mjs [--root <dir>]');
            process.exit(0);
        } else {
            console.error(`Unknown arg: ${argv[i]}`);
            process.exit(2);
        }
    }
    return args;
}

function walk(dir, out = []) {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
        if (SKIP_DIRS.has(name.name)) continue;
        const full = join(dir, name.name);
        if (name.isDirectory()) walk(full, out);
        else if (name.isFile()) out.push(full);
    }
    return out;
}

function isProbablyBinary(file) {
    const lower = file.toLowerCase();
    for (const ext of BINARY_EXT) if (lower.endsWith(ext)) return true;
    return false;
}

function scanText(source, text, hits) {
    for (const pattern of FORBIDDEN_CONTENT) {
        if (text.includes(pattern)) {
            hits.push({ source, kind: 'forbidden-content', pattern: mask(pattern) });
        }
    }
    for (const re of SENSITIVE_CONTENT) {
        const m = re.exec(text);
        if (m) {
            hits.push({ source, kind: 'sensitive-content', pattern: String(re), sample: mask(m[0].slice(0, 80)) });
        }
    }
}

function scanPath(source, hits) {
    const normalized = source.replace(/\\/g, '/');
    for (const re of FORBIDDEN_PATH_PATTERNS) {
        if (re.test(normalized)) {
            hits.push({ source, kind: 'forbidden-path', pattern: String(re) });
        }
    }
}

function mask(value) {
    if (value.length <= 4) return '*'.repeat(value.length);
    return `${value.slice(0, 2)}${'*'.repeat(Math.min(8, value.length - 4))}${value.slice(-2)}`;
}

function tryGit(root, args) {
    try {
        return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
        return null;
    }
}

function scanGitObjects(root, hits) {
    const inside = tryGit(root, ['rev-parse', '--is-inside-work-tree']);
    if (!inside || inside.trim() !== 'true') return { scanned: false, blobs: 0 };
    const gitRoot = tryGit(root, ['rev-parse', '--show-toplevel']);
    const normalizedRoot = resolve(root).replace(/\\/g, '/').toLowerCase();
    const normalizedGitRoot = (gitRoot || '').trim().replace(/\\/g, '/').toLowerCase();
    // Only scan git objects when scanning the repo root itself (avoid scanning a parent repo).
    if (normalizedGitRoot !== normalizedRoot) return { scanned: false, blobs: 0, reason: 'parent-git-repo' };

    const objects = new Set();
    const heads = tryGit(root, ['for-each-ref', '--format=%(objectname)', 'refs/heads']);
    const tags = tryGit(root, ['for-each-ref', '--format=%(objectname)', 'refs/tags']);
    const remotes = tryGit(root, ['for-each-ref', '--format=%(objectname)', 'refs/remotes']);
    const head = tryGit(root, ['rev-parse', '--verify', 'HEAD']);
    for (const chunk of [heads, tags, remotes, head]) {
        if (!chunk) continue;
        for (const line of chunk.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) objects.add(line);
    }

    // Scan commit messages (all refs).
    const log = tryGit(root, ['log', '--all', '--format=%H%n%B%n---END-COMMIT---']);
    let commitMessages = 0;
    if (log) {
        for (const block of log.split('---END-COMMIT---')) {
            const trimmed = block.trim();
            if (!trimmed) continue;
            const nl = trimmed.indexOf('\n');
            const sha = (nl >= 0 ? trimmed.slice(0, nl) : trimmed).trim();
            const msg = nl >= 0 ? trimmed.slice(nl + 1) : '';
            commitMessages += 1;
            scanText(`git-commit:${sha.slice(0, 12)}`, msg, hits);
        }
    }

    const blobIds = new Set();
    for (const obj of objects) {
        const ls = tryGit(root, ['ls-tree', '-r', '-z', '--full-tree', obj]);
        if (!ls) continue;
        for (const record of ls.split('\0').filter(Boolean)) {
            // format: "<mode> <type> <sha>\t<path>"
            const tab = record.indexOf('\t');
            if (tab < 0) continue;
            const meta = record.slice(0, tab);
            const path = record.slice(tab + 1);
            const parts = meta.split(' ');
            const type = parts[1];
            const sha = parts[2];
            if (type !== 'blob' || !sha) continue;
            blobIds.add(sha);
            scanPath(`git:${obj.slice(0, 12)}:${path}`, hits);
        }
    }

    for (const sha of blobIds) {
        let buf;
        try {
            buf = execFileSync('git', ['cat-file', '-p', sha], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] });
        } catch {
            continue;
        }
        // skip likely binary blobs
        if (buf.includes(0)) continue;
        scanText(`git-blob:${sha.slice(0, 12)}`, buf.toString('utf8'), hits);
    }

    return { scanned: true, blobs: blobIds.size, refs: objects.size, commitMessages };
}

function main() {
    const args = parseArgs(process.argv);
    const root = args.root;
    const hits = [];
    const files = walk(root);

    for (const file of files) {
        const rel = relative(root, file).replace(/\\/g, '/');
        scanPath(rel, hits);
        if (isProbablyBinary(file)) continue;
        let text;
        try {
            text = readFileSync(file, 'utf8');
        } catch {
            continue;
        }
        scanText(rel, text, hits);
    }

    const git = scanGitObjects(root, hits);

    const unique = [];
    const seen = new Set();
    for (const hit of hits) {
        const key = JSON.stringify(hit);
        if (seen.has(key)) continue;
        seen.add(key);
        unique.push(hit);
    }

    const summary = {
        root,
        scannedFiles: files.length,
        gitScanned: git.scanned,
        gitRefs: git.refs ?? 0,
        gitBlobs: git.blobs ?? 0,
        gitCommitMessages: git.commitMessages ?? 0,
        hits: unique.length,
    };
    console.log(JSON.stringify(summary, null, 2));
    if (unique.length > 0) {
        console.error('PUBLIC SAFETY SCAN FAILED:');
        for (const hit of unique) {
            console.error(`- [${hit.kind}] ${hit.source} :: ${hit.pattern}${hit.sample ? ` :: ${hit.sample}` : ''}`);
        }
        process.exit(1);
    }
    console.log('PUBLIC SAFETY SCAN OK');
}

main();

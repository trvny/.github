'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { discoverReadmes, updateReadme, syncBlocks } = require('./update-shared-readmes.cjs')._test;

const rootPaths = ['README.md', 'README_pl.md', 'README_zh.md'];
const profilePaths = rootPaths.map((path) => 'profile/' + path);
const blob = (path, mode = '100644') => ({ path, type: 'blob', mode });
const tree = (path, sha) => ({ path, type: 'tree', sha });

function githubFixture(trees) {
  const calls = [];
  const github = { rest: {
    repos: { get: async () => ({ data: { default_branch: 'main' } }) },
    git: { getTree: async (args) => {
      calls.push(args);
      assert.ok(Object.hasOwn(trees, args.tree_sha));
      return { data: trees[args.tree_sha] };
    } },
  } };
  return { github, calls };
}

test('discover root README files past Contents API limit, without writing symlinks', async () => {
  const entries = Array.from({ length: 1001 }, (_, index) => blob('file-' + index));
  const { github, calls } = githubFixture({ main: { tree: [...entries,
    blob('README.md', '120000'), blob('README_pl.md'), tree('README_zh.md', 'nested'),
  ] } });
  assert.deepEqual(await discoverReadmes(github, 'owner', 'repo', rootPaths), {
    branch: 'main', paths: ['README_pl.md'], symlinks: ['README.md'],
  });
  assert.deepEqual(calls, [{ owner: 'owner', repo: 'repo', tree_sha: 'main' }]);
});

test('profile translations do not require a primary README', async () => {
  const { github, calls } = githubFixture({
    main: { tree: [tree('profile', 'profile-tree')] },
    'profile-tree': { tree: [blob('README_zh.md'), blob('README_pl.md')] },
  });
  assert.deepEqual(await discoverReadmes(github, 'owner', 'repo', profilePaths), {
    branch: 'main', paths: ['profile/README_pl.md', 'profile/README_zh.md'], symlinks: [],
  });
  assert.deepEqual(calls.map((call) => call.tree_sha), ['main', 'profile-tree']);
});

test('symlink-only target is a safe no-op', async () => {
  const { github } = githubFixture({ main: { tree: [blob('README.md', '120000')] } });
  assert.deepEqual(await discoverReadmes(github, 'owner', 'repo', rootPaths), {
    branch: 'main', paths: [], symlinks: ['README.md'],
  });
});

test('missing root README, missing profile and truncated trees fail closed', async () => {
  const { github } = githubFixture({ main: { tree: [blob('README_pl.md')] } });
  await assert.rejects(discoverReadmes(github, 'owner', 'repo', rootPaths), /primary README is missing/);
  await assert.rejects(discoverReadmes(github, 'owner', 'repo', profilePaths), /no README files found/);
  const truncated = githubFixture({ main: { truncated: true, tree: [blob('README.md')] } });
  await assert.rejects(discoverReadmes(truncated.github, 'owner', 'repo', rootPaths), /incomplete README tree/);
});

test('translation removed after discovery is skipped, primary and other failures propagate', async () => {
  const messages = [];
  const github = { rest: { repos: { getContent: async () => {
    throw Object.assign(new Error('missing'), { status: 404 });
  } } } };
  const args = { github, core: { info: (message) => messages.push(message) },
    owner: 'owner', repo: 'repo', branch: 'main' };
  await updateReadme({ ...args, path: 'README_pl.md' });
  assert.match(messages[0], /skipping/);
  await assert.rejects(updateReadme({ ...args, path: 'README.md' }), /missing/);
  github.rest.repos.getContent = async () => { throw Object.assign(new Error('forbidden'), { status: 403 }); };
  await assert.rejects(updateReadme({ ...args, path: 'README_pl.md' }), /forbidden/);
});

test('dynamic replacements preserve literal dollar sequences', () => {
  const feed = '<!--README_FEED:START-->$& $1 $$<!--README_FEED:END-->';
  const quote = '<!--STARTS_HERE_QUOTE_README-->$& $1 $$<!--ENDS_HERE_QUOTE_README-->';
  const original = feed.replace('$& $1 $$', 'old') + '\n' + quote.replace('$& $1 $$', 'old');
  assert.equal(syncBlocks(original, feed, quote), feed + '\n' + quote);
});

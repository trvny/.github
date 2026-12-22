const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const {
  buildLanguageSvg,
  collectCommitAuthors,
  commitAuthorActor,
  keyFor,
  mergeAggregateById,
  normalizeActor,
} = require("./generate-contributors.cjs");

test("language card keeps a real donut and aggregated percentages", () => {
  const svg = buildLanguageSvg([["Kotlin", 50], ["TypeScript", 30], ["Python", 20]]);
  assert.equal((svg.match(/class="donut-segment"/g) || []).length, 3);
  assert.match(svg, /Kotlin 50\.0%/);
  assert.match(svg, /TypeScript 30\.0%/);
  assert.match(svg, /Python 20\.0%/);
  assert.match(svg, /trvny \+ travnie/);
  assert.match(svg, /linearGradient/);
  assert.doesNotMatch(svg, /class="track"/);
});

test("other groups languages beyond the top ten", () => {
  const svg = buildLanguageSvg(Array.from({ length: 12 }, (_, i) => [
    "Language" + i, 12 - i,
  ]));
  assert.equal((svg.match(/class="donut-segment"/g) || []).length, 11);
  assert.match(svg, /Other 3\.8%/);
});

test("empty and untrusted language names render safely", () => {
  const empty = buildLanguageSvg([["Kotlin", 0]]);
  assert.match(empty, /No language data available/);
  assert.doesNotMatch(empty, /class="donut-segment"/);
  const svg = buildLanguageSvg([["<script>&", 3]]);
  assert.match(svg, /&lt;script&gt;&amp;/);
  assert.doesNotMatch(svg, /<script>/);
});

test("pre-aggregated Other stays a single trailing bucket", () => {
  const svg = buildLanguageSvg([["Kotlin", 60], ["TypeScript", 30], ["Other", 10]]);
  assert.equal((svg.match(/Other 10\.0%/g) || []).length, 2);
  assert.equal((svg.match(/class="donut-segment"/g) || []).length, 3);
  const titles = [...svg.matchAll(/class="donut-segment"[^>]*><title>([^<]+)<\/title><\/circle>/g)]
    .map((match) => match[1]);
  assert.equal(titles.at(-1), "Other 10.0%");
});

test("donut arc lengths and offsets match each language share", () => {
  const svg = buildLanguageSvg([["Kotlin", 50], ["Python", 30], ["Other", 20]]);
  const arcs = [...svg.matchAll(/class="donut-segment"[^>]*stroke-dasharray="([\d.]+) ([\d.]+)" stroke-dashoffset="(-?[\d.]+)"/g)];
  assert.equal(arcs.length, 3);
  const circumference = 2 * Math.PI * 56;
  let offset = 0;
  for (const [index, arc] of arcs.entries()) {
    const length = Number(arc[1]);
    const gap = Number(arc[2]);
    const dashOffset = Number(arc[3]);
    const share = [0.5, 0.3, 0.2][index];
    assert.ok(Math.abs(length - circumference * share) < 0.001);
    assert.ok(Math.abs(length + gap - circumference) < 0.001);
    assert.ok(Math.abs(dashOffset + offset) < 0.001);
    offset += length;
  }
});

test("commit co-authors resolve from GraphQL user and noreply email", () => {
  const geminiUser = commitAuthorActor({
    name: "Gemini",
    email: "200291788+gemini-code-assist@users.noreply.github.com",
    user: {
      login: "gemini-code-assist",
      databaseId: 200291788,
      avatarUrl: "https://avatars.githubusercontent.com/u/200291788?v=4",
      url: "https://github.com/gemini-code-assist",
      __typename: "User",
    },
  });
  assert.equal(normalizeActor(geminiUser).id, 200291788);
  assert.equal(normalizeActor(geminiUser).login, "gemini-code-assist");

  const geminiBot = commitAuthorActor({
    name: "gemini-code-assist[bot]",
    email: "176961590+gemini-code-assist[bot]@users.noreply.github.com",
    user: null,
  });
  assert.deepEqual(normalizeActor(geminiBot), {
    id: 176961590,
    login: "gemini-code-assist[bot]",
    avatarUrl: "https://avatars.githubusercontent.com/u/176961590?v=4",
    profileUrl: "https://github.com/apps/gemini-code-assist",
    type: "Bot",
  });

  // Trailer-only co-authors resolve through the alias table to a display
  // name, with no invented account ID, avatar or profile URL.
  assert.deepEqual(
    normalizeActor(
      commitAuthorActor({ name: "Muse", email: "noreply@muse.ai", user: null }),
    ),
    { id: null, login: "Muse", avatarUrl: null, profileUrl: null, type: "User", unlinked: true },
  );
  assert.deepEqual(
    normalizeActor(
      commitAuthorActor({
        name: "Grok",
        email: "grok-export@users.noreply.github.com",
        user: null,
      }),
    ),
    { id: null, login: "Grok", avatarUrl: null, profileUrl: null, type: "User", unlinked: true },
  );

  // Unknown unlinked identity: nothing safe to put on the roster.
  assert.equal(
    commitAuthorActor({ name: "Someone", email: "someone@example.com", user: null }),
    null,
  );
  assert.equal(commitAuthorActor(null), null);
});

test("GraphQL bot display login canonicalizes to the REST login", () => {
  const copilot = normalizeActor({
    login: "Copilot",
    databaseId: 175728472,
    avatarUrl: "https://avatars.githubusercontent.com/in/946600?v=4",
    url: "https://github.com/apps/copilot-pull-request-reviewer",
    __typename: "Bot",
  });
  assert.equal(copilot.login, "copilot-pull-request-reviewer[bot]");
  assert.equal(copilot.id, 175728472);
});

test("merge by ID collapses duplicate accounts, keeps distinct ones", () => {
  const aggregate = new Map([
    ["login:copilot[bot]", {
      id: 175728472, login: "Copilot[bot]", type: "Bot", score: 3,
      avatarUrl: "https://avatars.githubusercontent.com/in/946600?v=4",
      profileUrl: "https://github.com/apps/copilot-pull-request-reviewer",
    }],
    ["id:175728472", {
      id: 175728472, login: "copilot-pull-request-reviewer[bot]",
      type: "Bot", score: 5,
      avatarUrl: "https://avatars.githubusercontent.com/in/946600?v=4",
      profileUrl: "https://github.com/apps/copilot-pull-request-reviewer",
    }],
    ["id:200291788", {
      id: 200291788, login: "gemini-code-assist", type: "User", score: 1,
      avatarUrl: null, profileUrl: "https://github.com/gemini-code-assist",
    }],
    ["id:176961590", {
      id: 176961590, login: "gemini-code-assist[bot]", type: "Bot", score: 1,
      avatarUrl: null,
      profileUrl: "https://github.com/apps/gemini-code-assist",
    }],
    ["login:claude", {
      id: null, login: "claude", type: "User", score: 2,
      avatarUrl: null, profileUrl: "https://github.com/claude",
    }],
    ["id:81847", {
      id: 81847, login: "claude", type: "User", score: 4,
      avatarUrl: "https://avatars.githubusercontent.com/u/81847?v=4",
      profileUrl: "https://github.com/claude",
    }],
  ]);

  const merged = mergeAggregateById(aggregate);
  assert.equal(merged.size, 4);

  const copilot = merged.get("id:175728472");
  assert.equal(copilot.login, "copilot-pull-request-reviewer[bot]");
  assert.equal(copilot.score, 8);

  // Same product, two accounts: both stay, like claude vs Claude[bot].
  assert.ok(merged.has("id:200291788"));
  assert.ok(merged.has("id:176961590"));

  const claude = merged.get("id:81847");
  assert.equal(claude.score, 6);
  assert.match(claude.avatarUrl, /u\/81847/);
});

test("commit author collection paginates the default branch history", async () => {
  const pages = [
    {
      repository: {
        defaultBranchRef: {
          target: {
            history: {
              nodes: [{
                id: "commit-1",
                authors: {
                  nodes: [
                    { name: "trvny", email: "x@example.com", user: {
                      login: "trvny", databaseId: 120686325,
                      avatarUrl: null, url: "https://github.com/trvny",
                      __typename: "User",
                    } },
                    { name: "Gemini", email: "200291788+gemini-code-assist@users.noreply.github.com", user: null },
                  ],
                  pageInfo: { hasNextPage: true, endCursor: "authors-1" },
                },
              }],
              pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
            },
          },
        },
      },
    },
    {
      repository: {
        defaultBranchRef: {
          target: {
            history: {
              nodes: [{
                id: "commit-1",
                authors: {
                  nodes: [
                    { name: "Muse", email: "noreply@muse.ai", user: null },
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    },
  ];
  const cursors = [];
  const github = {
    graphql: async (query, variables) => {
      if (query.includes("node(id:")) {
        assert.equal(variables.id, "commit-1");
        assert.equal(variables.cursor, "authors-1");
        return { node: { authors: {
          nodes: [
            { name: "gemini-code-assist[bot]", email: "176961590+gemini-code-assist[bot]@users.noreply.github.com", user: null },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        } } };
      }
      cursors.push(variables.cursor);
      return pages[cursors.length - 1];
    },
  };
  const seen = [];
  await collectCommitAuthors(
    github,
    { owner: { login: "travnie" }, name: "aistee" },
    (actor, score) => seen.push([actor.login, score]),
  );
  assert.deepEqual(cursors, [null, "cursor-1"]);
  assert.deepEqual(seen, [
    ["trvny", 0],
    ["gemini-code-assist", 1],
    ["gemini-code-assist[bot]", 1],
    ["Muse", 0],
  ]);
});

test("commit author collection tolerates an empty repository", async () => {
  const github = {
    graphql: async () => ({ repository: { defaultBranchRef: null } }),
  };
  let calls = 0;
  await collectCommitAuthors(
    github,
    { owner: { login: "trvny" }, name: "empty" },
    () => { calls += 1; },
  );
  assert.equal(calls, 0);
});

test("merge by ID never collapses distinct accounts sharing a login", () => {
  const aggregate = new Map([
    ["id:1", {
      id: 1, login: "shared", type: "User", score: 1,
      avatarUrl: null, profileUrl: "https://github.com/shared",
    }],
    ["id:2", {
      id: 2, login: "Shared", type: "Bot", score: 1,
      avatarUrl: null, profileUrl: "https://github.com/apps/shared",
    }],
  ]);
  assert.equal(mergeAggregateById(aggregate).size, 2);
});

test("GraphQL author selections query databaseId through concrete types", () => {
  // `author` is the Actor interface, which has no databaseId: a bare field makes
  // the whole query fail validation on the real API while mocks still pass.
  const lines = fs.readFileSync(path.join(__dirname, "generate-contributors.cjs"), "utf8").split("\n");
  let authorBlocks = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() !== "author {") continue;
    authorBlocks += 1;
    const indent = lines[i].search(/\S/);
    for (let j = i + 1; j < lines.length && lines[j].search(/\S/) > indent; j += 1) {
      assert.notEqual(lines[j].trim(), "databaseId", "bare databaseId under author at line " + (j + 1));
    }
  }
  assert.ok(authorBlocks >= 9, "expected the Actor author selections to be found");
});

test("a trailer alias never merges into a real account with the same login", () => {
  const alias = { id: null, login: "Muse", unlinked: true, score: 2 };
  const real = { id: 7, login: "muse", score: 3 };
  const merged = mergeAggregateById(new Map([[keyFor(alias), alias], [keyFor(real), real]]));
  assert.equal(merged.size, 2);
  assert.equal(merged.get("alias:muse").score, 2);
  assert.equal(merged.get("id:7").score, 3);
});

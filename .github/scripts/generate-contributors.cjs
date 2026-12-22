const fs = require("node:fs");
const path = require("node:path");

const OWNERS = (process.env.OWNERS || "trvny travnie").trim().split(/\s+/);
const OUTPUT_DIR = path.join("assets", "profile");
const STATE_PATH = path.join(OUTPUT_DIR, "contributors.json");
const SVG_PATH = path.join(OUTPUT_DIR, "contributors.svg");
const LANGUAGES_PATH = path.join(OUTPUT_DIR, "top-langs.svg");
const COLUMNS = 5;
const AVATAR_SIZE = 72;
const GAP = 18;
const MARGIN = 20;
const TITLE_HEIGHT = 66;
const FOOTER_GAP = 20;

// GraphQL reports some bots under a display login that differs from the REST
// login for the same account; canonicalize so both sources merge into one.
const LOGIN_ALIASES = new Map([
  ["copilot[bot]", "copilot-pull-request-reviewer[bot]"],
]);

// Co-authors known only from Co-authored-by trailers, with no GitHub account
// linked to the trailer email. Keyed by exact trailer email (lowercase);
// the roster entry is the display name only -- no account ID, avatar or
// profile URL is invented for them.
const TRAILER_ALIASES = new Map([
  ["noreply@muse.ai", { login: "Muse" }],
  ["grok-export@users.noreply.github.com", { login: "Grok" }],
]);

function keyFor(member) {
  // A trailer-only name must never collide with a real account of the same login.
  if (member.unlinked) return `alias:${member.login.toLowerCase()}`;
  return Number.isSafeInteger(member.id) && member.id > 0
    ? `id:${member.id}`
    : `login:${member.login.toLowerCase()}`;
}

function stableMember(member) {
  return {
    id: member.id || null,
    login: member.login,
    avatarUrl: member.avatarUrl || null,
    profileUrl: member.profileUrl || null,
    type: member.type || "User",
    ...(member.unlinked && { unlinked: true }),
  };
}

function sameMembers(previous, current) {
  if (previous.length !== current.length) return false;
  const currentByKey = new Map(current.map((member) => [keyFor(member), stableMember(member)]));
  return previous.every((member) => {
    const next = currentByKey.get(keyFor(member));
    return next && JSON.stringify(stableMember(member)) === JSON.stringify(next);
  });
}

function normalizeActor(actor) {
  if (!actor?.login) return null;
  const type = actor.type || actor.__typename || "User";
  if (type === "Organization") return null;
  const rawLogin = type === "Bot" && !actor.login.endsWith("[bot]")
    ? `${actor.login}[bot]`
    : actor.login;
  const login = LOGIN_ALIASES.get(rawLogin.toLowerCase()) || rawLogin;
  const id = [actor.id, actor.databaseId].find(
    (value) => Number.isSafeInteger(value) && value > 0,
  );
  return {
    id: id || null,
    login,
    avatarUrl: actor.avatar_url || actor.avatarUrl || null,
    profileUrl: "profileUrl" in actor
      ? actor.profileUrl
      : actor.html_url ||
        (actor.url?.startsWith("https://github.com/") ? actor.url : null) ||
        (type === "Bot"
          ? `https://github.com/apps/${login.replace(/\[bot\]$/i, "")}`
          : `https://github.com/${login}`),
    type,
    ...(actor.unlinked && { unlinked: true }),
  };
}

function escapeXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

async function listRepositories(github) {
  const repositories = [];

  for (const owner of OWNERS) {
    const { data: account } = await github.rest.users.getByUsername({
      username: owner,
    });
    const owned =
      account.type === "Organization"
        ? await github.paginate(github.rest.repos.listForOrg, {
            org: owner,
            type: "public",
            sort: "full_name",
            direction: "asc",
            per_page: 100,
          })
        : await github.paginate(github.rest.repos.listForUser, {
            username: owner,
            type: "owner",
            sort: "full_name",
            direction: "asc",
            per_page: 100,
          });
    repositories.push(...owned);
  }

  return [...new Map(repositories.map((repo) => [repo.full_name, repo])).values()]
    .filter((repo) => OWNERS.includes(repo.owner.login))
    .filter((repo) => !repo.private && !repo.disabled && !repo.fork)
    .sort((left, right) => left.full_name.localeCompare(right.full_name));
}

async function listContributors(github, repo) {
  try {
    return await github.paginate(github.rest.repos.listContributors, {
      owner: repo.owner.login,
      repo: repo.name,
      anon: "0",
      per_page: 100,
    });
  } catch (error) {
    if (error?.status === 204 || error?.status === 409) return [];
    throw error;
  }
}

// Commit authorship is the only trace some contributors leave: co-authors
// (Co-authored-by trailers) never appear in the contributors API, and agents
// such as Gemini Code Assist may have no PR, review or comment activity at
// all. GraphQL Commit.authors covers the author and every co-author and
// resolves each to a GitHub account when the email is linked to one.
function commitAuthorActor(author) {
  if (!author) return null;
  if (author.user?.login) return author.user;

  const alias = TRAILER_ALIASES.get((author.email || "").toLowerCase());
  if (alias) {
    return {
      id: null,
      login: alias.login,
      avatar_url: null,
      profileUrl: null,
      type: "User",
      unlinked: true,
    };
  }

  // Unresolved by GraphQL, but a noreply email still carries the account:
  // "176961590+gemini-code-assist[bot]@users.noreply.github.com".
  const match = /^(\d+)\+([^@]+)@users\.noreply\.github\.com$/i.exec(
    author.email || "",
  );
  if (!match) return null;

  const id = Number(match[1]);
  const login = match[2];
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const isBot = login.endsWith("[bot]");
  return {
    id,
    login,
    avatar_url: `https://avatars.githubusercontent.com/u/${id}?v=4`,
    html_url: isBot
      ? `https://github.com/apps/${login.slice(0, -"[bot]".length)}`
      : `https://github.com/${login}`,
    type: isBot ? "Bot" : "User",
  };
}

async function commitAuthorPages(github, commitId, cursor) {
  const data = await github.graphql(
    `query($id: ID!, $cursor: String) {
      node(id: $id) {
        ... on Commit {
          authors(first: 100, after: $cursor) {
            nodes {
              name
              email
              user {
                login
                databaseId
                avatarUrl
                url
                __typename
              }
            }
            pageInfo {
              hasNextPage
              endCursor
            }
          }
        }
      }
    }`,
    { id: commitId, cursor },
  );

  return data.node?.authors;
}

async function collectCommitAuthors(github, repo, addActor) {
  let cursor = null;

  do {
    const data = await github.graphql(
      `query($owner: String!, $name: String!, $cursor: String) {
        repository(owner: $owner, name: $name) {
          defaultBranchRef {
            target {
              ... on Commit {
                history(first: 100, after: $cursor) {
                  nodes {
                    id
                    authors(first: 100) {
                      nodes {
                        name
                        email
                        user {
                          login
                          databaseId
                          avatarUrl
                          url
                          __typename
                        }
                      }
                      pageInfo {
                        hasNextPage
                        endCursor
                      }
                    }
                  }
                  pageInfo {
                    hasNextPage
                    endCursor
                  }
                }
              }
            }
          }
        }
      }`,
      {
        owner: repo.owner.login,
        name: repo.name,
        cursor,
      },
    );

    const history = data.repository?.defaultBranchRef?.target?.history;
    if (!history) return;

    for (const commit of history.nodes) {
      // The git author is always first in Commit.authors and already scored
      // via the contributors API contributions count, so only co-authors
      // earn score here; the author still registers with score 0 in case
      // the contributors API missed them.
      const addAuthors = (authors, firstIsGitAuthor = false) => {
        (authors?.nodes || []).forEach((author, index) => {
          const actor = commitAuthorActor(author);
          if (actor) addActor(actor, firstIsGitAuthor && index === 0 ? 0 : 1);
        });
      };
      addAuthors(commit.authors, true);

      let authorCursor = commit.authors?.pageInfo?.hasNextPage
        ? commit.authors.pageInfo.endCursor
        : null;
      while (authorCursor) {
        const authors = await commitAuthorPages(github, commit.id, authorCursor);
        if (!authors) break;
        addAuthors(authors);
        authorCursor = authors.pageInfo.hasNextPage
          ? authors.pageInfo.endCursor
          : null;
      }
    }

    cursor = history.pageInfo.hasNextPage ? history.pageInfo.endCursor : null;
  } while (cursor);
}

// Repository-wide endpoints cover activity outside PR authorship/reviews.
async function collectRepositoryActivityActors(github, repo, addActor) {
  const { login: owner } = repo.owner;
  const { name } = repo;
  const sources = [
    ["GET /repos/{owner}/{repo}/issues", "user", 2, { state: "all" }],
    ["GET /repos/{owner}/{repo}/issues/comments", "user", 1, {}],
    ["GET /repos/{owner}/{repo}/pulls/comments", "user", 1, {}],
    ["GET /repos/{owner}/{repo}/comments", "user", 1, {}],
  ];

  for (const [route, field, weight, options] of sources) {
    if (repo.has_issues === false && route.endsWith("/issues")) {
      continue;
    }

    let items;
    try {
      items = await github.paginate(route, {
        owner,
        repo: name,
        per_page: 100,
        ...options,
      });
    } catch (error) {
      if (repo.has_issues === false && [404, 410].includes(error.status)) {
        continue;
      }
      throw error;
    }
    for (const item of items) {
      if (field === "user" && route.endsWith("/issues") && item.pull_request) {
        continue;
      }
      addActor(item[field], weight);
    }
  }
}

async function pullRequestReviewPages(github, pullId, cursor) {
  const data = await github.graphql(
    `query($id: ID!, $cursor: String) {
      node(id: $id) {
        ... on PullRequest {
          reviews(first: 100, after: $cursor) {
            nodes {
              submittedAt
              author {
                login
                ... on User { databaseId }
                ... on Bot { databaseId }
                avatarUrl
                url
                __typename
              }
            }
            pageInfo {
              hasNextPage
              endCursor
            }
          }
        }
      }
    }`,
    { id: pullId, cursor },
  );

  return data.node?.reviews;
}

async function collectPullRequestActors(github, repo, addActor) {
  let cursor = null;

  do {
    const data = await github.graphql(
      `query($owner: String!, $name: String!, $cursor: String) {
        repository(owner: $owner, name: $name) {
          pullRequests(
            first: 100
            after: $cursor
            states: [OPEN, CLOSED, MERGED]
            orderBy: { field: CREATED_AT, direction: DESC }
          ) {
            nodes {
              id
              closedAt
              author {
                login
                ... on User { databaseId }
                ... on Bot { databaseId }
                avatarUrl
                url
                __typename
              }
              reviews(first: 100) {
                nodes {
                  submittedAt
                  author {
                    login
                    ... on User { databaseId }
                    ... on Bot { databaseId }
                    avatarUrl
                    url
                    __typename
                  }
                }
                pageInfo {
                  hasNextPage
                  endCursor
                }
              }
            }
            pageInfo {
              hasNextPage
              endCursor
            }
          }
        }
      }`,
      {
        owner: repo.owner.login,
        name: repo.name,
        cursor,
      },
    );

    const page = data.repository?.pullRequests;
    if (!page) break;

    for (const pull of page.nodes) {
      addActor(pull.author, 2);
      const addTimelyReview = (review) => {
        if (!review.submittedAt) return;
        if (pull.closedAt && Date.parse(review.submittedAt) > Date.parse(pull.closedAt)) return;
        addActor(review.author, 1);
      };
      for (const review of pull.reviews.nodes) addTimelyReview(review);

      let reviewCursor = pull.reviews.pageInfo.hasNextPage
        ? pull.reviews.pageInfo.endCursor
        : null;
      while (reviewCursor) {
        const reviews = await pullRequestReviewPages(github, pull.id, reviewCursor);
        if (!reviews) break;
        for (const review of reviews.nodes) addTimelyReview(review);
        reviewCursor = reviews.pageInfo.hasNextPage ? reviews.pageInfo.endCursor : null;
      }
    }

    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);
}

async function discussionReplyPages(github, commentId, cursor) {
  const data = await github.graphql(
    `query($id: ID!, $cursor: String) {
      node(id: $id) {
        ... on DiscussionComment {
          replies(first: 50, after: $cursor) {
            nodes {
              author {
                login
                ... on User { databaseId }
                ... on Bot { databaseId }
                avatarUrl
                url
                __typename
              }
            }
            pageInfo {
              hasNextPage
              endCursor
            }
          }
        }
      }
    }`,
    { id: commentId, cursor },
  );

  const page = data.node?.replies;
  if (!page) throw new Error(`Missing replies page for discussion comment ${commentId}`);
  return page;
}

async function addDiscussionCommentPage(github, comments, addActor) {
  for (const comment of comments.nodes) {
    addActor(comment.author, 1);
    for (const reply of comment.replies.nodes) addActor(reply.author, 1);

    let replyCursor = comment.replies.pageInfo.hasNextPage
      ? comment.replies.pageInfo.endCursor
      : null;
    while (replyCursor) {
      const replies = await discussionReplyPages(github, comment.id, replyCursor);
      for (const reply of replies.nodes) addActor(reply.author, 1);
      replyCursor = replies.pageInfo.hasNextPage ? replies.pageInfo.endCursor : null;
    }
  }
}

async function discussionCommentPages(github, discussionId, cursor) {
  const data = await github.graphql(
    `query($id: ID!, $cursor: String) {
      node(id: $id) {
        ... on Discussion {
          comments(first: 50, after: $cursor) {
            nodes {
              id
              author {
                login
                ... on User { databaseId }
                ... on Bot { databaseId }
                avatarUrl
                url
                __typename
              }
              replies(first: 50) {
                nodes {
                  author {
                    login
                    ... on User { databaseId }
                    ... on Bot { databaseId }
                    avatarUrl
                    url
                    __typename
                  }
                }
                pageInfo {
                  hasNextPage
                  endCursor
                }
              }
            }
            pageInfo {
              hasNextPage
              endCursor
            }
          }
        }
      }
    }`,
    { id: discussionId, cursor },
  );

  const page = data.node?.comments;
  if (!page) throw new Error(`Missing comments page for discussion ${discussionId}`);
  return page;
}

async function collectDiscussionActors(github, repo, addActor) {
  let cursor = null;

  do {
    const data = await github.graphql(
      `query($owner: String!, $name: String!, $cursor: String) {
        repository(owner: $owner, name: $name) {
          discussions(first: 25, after: $cursor) {
            nodes {
              id
              author {
                login
                ... on User { databaseId }
                ... on Bot { databaseId }
                avatarUrl
                url
                __typename
              }
              comments(first: 50) {
                nodes {
                  id
                  author {
                    login
                    ... on User { databaseId }
                    ... on Bot { databaseId }
                    avatarUrl
                    url
                    __typename
                  }
                  replies(first: 50) {
                    nodes {
                      author {
                        login
                        ... on User { databaseId }
                        ... on Bot { databaseId }
                        avatarUrl
                        url
                        __typename
                      }
                    }
                    pageInfo {
                      hasNextPage
                      endCursor
                    }
                  }
                }
                pageInfo {
                  hasNextPage
                  endCursor
                }
              }
            }
            pageInfo {
              hasNextPage
              endCursor
            }
          }
        }
      }`,
      {
        owner: repo.owner.login,
        name: repo.name,
        cursor,
      },
    );

    const page = data.repository?.discussions;
    if (!page) throw new Error(`Missing discussions page for ${repo.full_name}`);

    for (const discussion of page.nodes) {
      addActor(discussion.author, 2);
      await addDiscussionCommentPage(github, discussion.comments, addActor);

      let commentCursor = discussion.comments.pageInfo.hasNextPage
        ? discussion.comments.pageInfo.endCursor
        : null;
      while (commentCursor) {
        const comments = await discussionCommentPages(
          github,
          discussion.id,
          commentCursor,
        );
        await addDiscussionCommentPage(github, comments, addActor);
        commentCursor = comments.pageInfo.hasNextPage
          ? comments.pageInfo.endCursor
          : null;
      }
    }

    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);
}


// The same account can arrive under different logins (REST vs GraphQL bot
// names) or with an ID from one source and without from another. Merge those
// entries so the roster lists each account once, keyed by ID when known.
function canonicalRank(member) {
  let rank = 0;
  const profileSlug = /github\.com\/(?:apps\/)?([^/]+)\/?$/.exec(
    member.profileUrl || "",
  )?.[1];
  const loginSlug = member.login.replace(/\[bot\]$/i, "");
  if (profileSlug && profileSlug.toLowerCase() === loginSlug.toLowerCase()) {
    rank += 2;
  }
  if (member.avatarUrl) rank += 1;
  return rank;
}

function mergeAggregateById(aggregate) {
  const merged = [];

  for (const member of aggregate.values()) {
    const existing = merged.find((candidate) =>
      Boolean(candidate.unlinked) === Boolean(member.unlinked) &&
      (member.id && candidate.id
        ? member.id === candidate.id
        : candidate.login.toLowerCase() === member.login.toLowerCase()),
    );
    if (!existing) {
      merged.push({ ...member });
      continue;
    }

    const [canonical, other] =
      canonicalRank(member) > canonicalRank(existing) ||
      (canonicalRank(member) === canonicalRank(existing) &&
        member.score > existing.score)
        ? [member, existing]
        : [existing, member];
    Object.assign(existing, {
      id: existing.id || member.id || null,
      login: canonical.login,
      avatarUrl: canonical.avatarUrl || other.avatarUrl || null,
      profileUrl: canonical.profileUrl || other.profileUrl || null,
      type: canonical.type || other.type || "User",
      score: existing.score + member.score,
    });
  }

  return new Map(merged.map((member) => [keyFor(member), member]));
}

async function fillMissingIds(github, core, aggregate, previousMembers) {
  const previousIds = new Map(
    previousMembers
      .filter((member) => !member.unlinked)
      .map((member) => [member.login.toLowerCase(), member.id]),
  );
  const lookupCache = new Map();

  for (const member of aggregate.values()) {
    // Trailer-only co-authors have no GitHub account; never resolve their
    // display name to an unrelated account that happens to share it.
    if (member.id || member.unlinked) continue;

    const previousId = previousIds.get(member.login.toLowerCase());
    if (Number.isSafeInteger(previousId) && previousId > 0) {
      member.id = previousId;
      continue;
    }

    const username = member.type === "Bot" && !member.login.endsWith("[bot]")
      ? `${member.login}[bot]`
      : member.login;
    if (!lookupCache.has(username)) {
      let id = null;
      try {
        const { data } = await github.rest.users.getByUsername({ username });
        if (
          (data.login?.toLowerCase() === username.toLowerCase() ||
            (member.type === "Bot" && data.type === "Bot" && Boolean(data.login))) &&
          data.type === member.type &&
          Number.isSafeInteger(data.id) &&
          data.id > 0
        ) {
          id = data.id;
        } else {
          core.warning(`${username}: unexpected GitHub identity; leaving ID unresolved`);
        }
      } catch (error) {
        core.warning(`${username}: cannot resolve contributor ID (${error.message})`);
      }
      lookupCache.set(username, id);
    }
    if (lookupCache.get(username)) member.id = lookupCache.get(username);
  }
}

async function avatarDataUri(avatarUrl) {
  if (!avatarUrl) return null;

  const url = new URL(avatarUrl);
  url.searchParams.set("s", "144");

  const response = await fetch(url, {
    headers: { "User-Agent": "trvny-contributors-card" },
  });
  if (!response.ok) return null;

  const mime = (response.headers.get("content-type") || "").split(";")[0].trim();
  if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(mime)) return null;

  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > 1024 * 1024) return null;
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

function buildLanguageSvg(languages) {
  const colors = {
    TypeScript: "#3178c6", Python: "#3572a5", JavaScript: "#f1e05a",
    Kotlin: "#a97bff", Markdown: "#083fa1", HTML: "#e34c26",
    CSS: "#563d7c", Lua: "#000080", Shell: "#89e051",
    PowerShell: "#012456", Astro: "#ff5d01", MDX: "#fcb32c",
    Java: "#b07219", Dart: "#00b4ab", Swift: "#f05138",
    Rust: "#dea584", Go: "#00add8", Ruby: "#701516",
    "C++": "#f34b7d", C: "#555555",
  };
  const valid = languages.filter(([, bytes]) => Number.isFinite(bytes) && bytes > 0);
  const total = valid.reduce((sum, [, bytes]) => sum + bytes, 0);
  const sorted = valid
    .filter(([name]) => name !== "Other")
    .sort((a, b) => b[1] - a[1]);
  const top = sorted.slice(0, 10);
  const other = valid
    .filter(([name]) => name === "Other")
    .reduce((sum, [, bytes]) => sum + bytes, 0) +
    sorted.slice(10).reduce((sum, [, bytes]) => sum + bytes, 0);
  if (other > 0) top.push(["Other", other]);

  const colorFor = (name) => {
    if (colors[name]) return colors[name];
    let hash = 0;
    for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) % 360;
    return `hsl(${hash} 65% 50%)`;
  };
  const cx = 263;
  const cy = 181;
  const radius = 56;
  const circumference = 2 * Math.PI * radius;
  let offset = 0;
  const segments = top.map(([name, bytes]) => {
    const length = (bytes / total) * circumference;
    const dashOffset = offset;
    offset += length;
    return `<circle class="donut-segment" cx="${cx}" cy="${cy}" r="${radius}" fill="none" stroke="${colorFor(name)}" stroke-width="16" stroke-dasharray="${length.toFixed(4)} ${(circumference - length).toFixed(4)}" stroke-dashoffset="${(-dashOffset).toFixed(4)}" transform="rotate(-90 ${cx} ${cy})"><title>${escapeXml(name)} ${(bytes / total * 100).toFixed(1)}%</title></circle>`;
  }).join("\n");
  const legend = top.map(([name, bytes], index) => {
    const y = 36 + index * 28;
    return `<g><circle cx="30" cy="${y - 4}" r="5" fill="${colorFor(name)}"/><text class="lang" x="43" y="${y}">${escapeXml(name)} ${(bytes / total * 100).toFixed(1)}%</text></g>`;
  }).join("\n");
  const empty = total ? "" : `<text class="lang" x="30" y="75">No language data available.</text>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="350" height="377" viewBox="0 0 350 377" role="img" aria-labelledby="title description">
<title id="title">Repository languages</title>
<desc id="description">GitHub-reported source bytes across public, non-fork repositories owned by trvny and travnie, including archives. Not a measure of developer productivity.</desc>
<defs><linearGradient id="gradient" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#4158d0"/><stop offset="50%" stop-color="#c850c0"/><stop offset="100%" stop-color="#ffcc70"/></linearGradient></defs>
<style>
.lang{fill:#fff;font:400 11.5px "Segoe UI",Ubuntu,sans-serif}
.caption{fill:#fff;fill-opacity:.87;font:11px "Segoe UI",Ubuntu,sans-serif}
</style>
<rect x=".5" y=".5" width="349" height="376" rx="5" fill="url(#gradient)" stroke="#e4e2e2"/>
${legend}
${empty}
<circle cx="${cx}" cy="${cy}" r="${radius}" fill="none" stroke="#fff" stroke-opacity=".22" stroke-width="16"/>
${segments}
<text class="caption" x="26" y="356">trvny + travnie · public repositories · no forks</text>
</svg>
`;
}

function readState() {
  if (!fs.existsSync(STATE_PATH)) return { version: 1, members: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
    if (parsed?.version === 1 && Array.isArray(parsed.members)) return parsed;
  } catch {
    // Bad state -> rebuild.
  }
  return { version: 1, members: [] };
}

function buildSvg(members, avatars) {
  const rows = Math.max(1, Math.ceil(members.length / COLUMNS));
  const width = MARGIN * 2 + COLUMNS * AVATAR_SIZE + (COLUMNS - 1) * GAP;
  const height =
    TITLE_HEIGHT +
    rows * AVATAR_SIZE +
    Math.max(0, rows - 1) * GAP +
    FOOTER_GAP;

  const countText = String(members.length);
  const countWidth = 42 + Math.max(0, countText.length - 1) * 12;
  const countX = MARGIN + 202;

  const defs = members.map((_, index) => {
    const col = index % COLUMNS;
    const row = Math.floor(index / COLUMNS);
    const x = MARGIN + col * (AVATAR_SIZE + GAP);
    const y = TITLE_HEIGHT + row * (AVATAR_SIZE + GAP);
    const cx = x + AVATAR_SIZE / 2;
    const cy = y + AVATAR_SIZE / 2;
    return `<clipPath id="avatar-${index}"><circle cx="${cx}" cy="${cy}" r="${AVATAR_SIZE / 2 - 3}"/></clipPath>`;
  }).join("");

  const nodes = members.map((member, index) => {
    const col = index % COLUMNS;
    const row = Math.floor(index / COLUMNS);
    const x = MARGIN + col * (AVATAR_SIZE + GAP);
    const y = TITLE_HEIGHT + row * (AVATAR_SIZE + GAP);
    const cx = x + AVATAR_SIZE / 2;
    const cy = y + AVATAR_SIZE / 2;
    const avatar = avatars[index];
    const title = escapeXml(member.login);

    const image = avatar
      ? `<image href="${avatar}" x="${x + 3}" y="${y + 3}" width="${AVATAR_SIZE - 6}" height="${AVATAR_SIZE - 6}" preserveAspectRatio="xMidYMid slice" clip-path="url(#avatar-${index})"/>`
      : `<circle class="fallback" cx="${cx}" cy="${cy}" r="${AVATAR_SIZE / 2 - 3}"/><text class="initial" x="${cx}" y="${cy + 7}" text-anchor="middle">${escapeXml(member.login.slice(0, 2).toUpperCase())}</text>`;

    return `<g><title>${title}</title><circle class="ring" cx="${cx}" cy="${cy}" r="${AVATAR_SIZE / 2 - 1}"/>${image}</g>`;
  }).join("");

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="title desc">
<title id="title">Contributors</title>
<desc id="desc">${members.length} unique contributors from commits, issues, pull requests, reviews, comments, and discussions across public trvny and travnie repositories.</desc>
<style>
  .bg { fill: #ffffff; stroke: #d0d7de; }
  .heading { fill: #1f2328; font: 700 28px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  .count-bg { fill: #eaeef2; }
  .count { fill: #57606a; font: 700 24px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  .ring { fill: #f6f8fa; stroke: #d0d7de; stroke-width: 3; }
  .fallback { fill: #eaeef2; }
  .initial { fill: #57606a; font: 700 18px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  @media (prefers-color-scheme: dark) {
    .bg { fill: #0d1117; stroke: #30363d; }
    .heading { fill: #e6edf3; }
    .count-bg { fill: #21262d; }
    .count { fill: #8c959f; }
    .ring { fill: #161b22; stroke: #30363d; }
    .fallback { fill: #21262d; }
    .initial { fill: #8c959f; }
  }
</style>
<rect class="bg" x="1.5" y="1.5" width="${width - 3}" height="${height - 3}" rx="16"/>
<text class="heading" x="${MARGIN}" y="40">Contributors</text>
<rect class="count-bg" x="${countX}" y="14" width="${countWidth}" height="36" rx="18"/>
<text class="count" x="${countX + countWidth / 2}" y="40" text-anchor="middle">${countText}</text>
<defs>${defs}</defs>
${nodes}
</svg>
`;
}

module.exports = async ({ github, core }) => {
  const force = process.env.FORCE_CONTRIBUTORS === "true";
  const repositories = await listRepositories(github);
  let aggregate = new Map();
  const languageTotals = new Map();

  const addActor = (actor, score = 1) => {
    const member = normalizeActor(actor);
    if (!member) return;

    const key = keyFor(member);
    const previous = aggregate.get(key);
    if (previous) {
      previous.score += score;
      if (!previous.id && member.id) previous.id = member.id;
      if (member.avatarUrl) previous.avatarUrl = member.avatarUrl;
      if (member.profileUrl) previous.profileUrl = member.profileUrl;
      if (member.type) previous.type = member.type;
      return;
    }

    aggregate.set(key, { ...member, score });
  };

  for (const repo of repositories) {
    const { data: languages } = await github.rest.repos.listLanguages({
      owner: repo.owner.login,
      repo: repo.name,
    });
    for (const [language, bytes] of Object.entries(languages)) {
      if (Number.isSafeInteger(bytes) && bytes > 0) {
        languageTotals.set(language, (languageTotals.get(language) || 0) + bytes);
      }
    }

    const contributors = await listContributors(github, repo);
    for (const contributor of contributors) {
      addActor(contributor, Number(contributor.contributions) || 1);
    }

    await collectCommitAuthors(github, repo, addActor);
    await collectPullRequestActors(github, repo, addActor);
    await collectRepositoryActivityActors(github, repo, addActor);
    if (repo.has_discussions !== false) {
      await collectDiscussionActors(github, repo, addActor);
    }
  }

  const languagesSvg = buildLanguageSvg([...languageTotals]);
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  if (!fs.existsSync(LANGUAGES_PATH) ||
      fs.readFileSync(LANGUAGES_PATH, "utf8") !== languagesSvg) {
    fs.writeFileSync(LANGUAGES_PATH, languagesSvg, "utf8");
    core.notice(`Repository language card updated across ${repositories.length} repositories.`);
  }

  const previousState = readState();
  await fillMissingIds(github, core, aggregate, previousState.members);
  aggregate = mergeAggregateById(aggregate);
  const previousKeys = new Set(previousState.members.map(keyFor));
  const currentKeys = new Set(aggregate.keys());
  const currentMembers = [...aggregate.values()].map(({ score, ...member }) => member);
  const outputsExist = fs.existsSync(STATE_PATH) && fs.existsSync(SVG_PATH);

  if (!force && outputsExist && sameMembers(previousState.members, currentMembers)) {
    core.info(`Contributor roster unchanged: ${currentKeys.size} unique members.`);
    return;
  }

  const previousOrder = [...new Set(
    previousState.members
      .map(keyFor)
      .filter((key) => aggregate.has(key)),
  )];
  const previousOrderSet = new Set(previousOrder);
  const newcomers = [...aggregate.entries()]
    .filter(([key]) => !previousOrderSet.has(key))
    .sort(([, left], [, right]) =>
      right.score - left.score || left.login.localeCompare(right.login),
    )
    .map(([key]) => key);

  const orderedKeys = previousOrder.length
    ? [...previousOrder, ...newcomers]
    : [...aggregate.entries()]
        .sort(([, left], [, right]) =>
          right.score - left.score || left.login.localeCompare(right.login),
        )
        .map(([key]) => key);

  const members = orderedKeys.map((key) => {
    const { score, ...member } = aggregate.get(key);
    return member;
  });

  const avatars = [];
  for (const member of members) {
    try {
      avatars.push(await avatarDataUri(member.avatarUrl));
    } catch (error) {
      core.warning(`Avatar fetch failed for ${member.login}: ${error.message}`);
      avatars.push(null);
    }
  }

  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  fs.writeFileSync(
    STATE_PATH,
    `${JSON.stringify({ version: 1, members }, null, 2)}\n`,
    "utf8",
  );
  fs.writeFileSync(SVG_PATH, buildSvg(members, avatars), "utf8");

  const added = [...currentKeys].filter((key) => !previousKeys.has(key)).length;
  const removed = [...previousKeys].filter((key) => !currentKeys.has(key)).length;
  core.notice(
    `Contributor roster updated: ${members.length} total, +${added}, -${removed}. ` +
    `Scanned ${repositories.length} public repositories.`,
  );
};

module.exports.buildLanguageSvg = buildLanguageSvg;
module.exports.buildSvg = buildSvg;
module.exports.collectCommitAuthors = collectCommitAuthors;
module.exports.commitAuthorActor = commitAuthorActor;
module.exports.keyFor = keyFor;
module.exports.mergeAggregateById = mergeAggregateById;
module.exports.normalizeActor = normalizeActor;

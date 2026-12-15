import { readFile, writeFile } from "node:fs/promises";
import { execSync } from "node:child_process";

const USERNAME = process.env.GITHUB_USERNAME || "ThejanMihisara";
const STATS_TOKEN = process.env.GH_STATS_TOKEN;
const ACTIONS_TOKEN = process.env.GITHUB_TOKEN;
let token = STATS_TOKEN || ACTIONS_TOKEN;
const API_URL = "https://api.github.com/graphql";
const NOW = new Date();
const START_YEAR = Number(process.env.GITHUB_STATS_START_YEAR || 2024);
const DISPLAY_TIME_ZONE = process.env.GITHUB_STATS_TIME_ZONE || "Asia/Colombo";
const REQUIRE_PRIVATE_REPO_ACCESS = process.env.REQUIRE_PRIVATE_REPO_ACCESS === "true";
const RUN_LARGEST_STREAK_SAMPLE_TEST = process.env.TEST_LARGEST_STREAK === "true";
const HISTORICAL_BOT_CUTOFF_DATE = process.env.HISTORICAL_BOT_CUTOFF_DATE || "2026-09-21";
const YEARS = buildYears(START_YEAR, NOW.getUTCFullYear());

if (RUN_LARGEST_STREAK_SAMPLE_TEST) {
  runLargestStreakSampleTest();
  process.exit(0);
}

if (!token) {
  throw new Error("GH_STATS_TOKEN or GITHUB_TOKEN is required to fetch GitHub analytics.");
}

const LANGUAGE_COLORS = {
  JavaScript: "#f1e05a",
  TypeScript: "#3178c6",
  PHP: "#4F5D95",
  Blade: "#f7523f",
  Java: "#b07219",
  HTML: "#e34c26",
  CSS: "#663399",
  Python: "#3572A5",
  "C++": "#f34b7d",
  C: "#555555",
  Shell: "#89e051",
  Dart: "#00B4AB",
};

const data = await fetchAnalytics();
const repos = await fetchAccessibleRepos();
const [authorFilters, prCount, issueCount, languages] = await Promise.all([
  fetchAuthorFilters(),
  fetchIssueSearchCount(`type:pr author:${USERNAME}`),
  fetchIssueSearchCount(`type:issue author:${USERNAME}`),
  fetchLanguages(repos),
]);
validateTokenAccess(repos, authorFilters);
const authorQueries = buildAuthorSearchQueries(authorFilters);
// GitHub's search and core REST APIs share secondary rate limits. Run these
// high-volume commit scans one at a time to avoid flooding both at once.
const searchCommitCount = await fetchCommitSearchCount(authorQueries);
const branchCommitCount = await fetchBranchCommitCount(repos, authorFilters);
const stats = buildStats(data, {
  commits: Math.max(searchCommitCount, branchCommitCount),
  searchCommits: searchCommitCount,
  branchCommits: branchCommitCount,
  prs: prCount,
  issues: issueCount,
  languages,
}, repos);
await writeFile("github-analytics.svg", renderSvg(stats), "utf8");
await updateReadmeTimestamp(stats.updatedAt);

async function fetchAnalytics() {
  const contributionFields = YEARS.map(({ alias, from, to }) => `
        ${alias}: contributionsCollection(from: "${from}", to: "${to}") {
          restrictedContributionsCount
          totalCommitContributions
          totalIssueContributions
          totalPullRequestContributions
          totalRepositoryContributions
          contributionCalendar {
            totalContributions
            weeks {
              contributionDays {
                date
                contributionCount
              }
            }
          }
          commitContributionsByRepository(maxRepositories: 100) {
            repository {
              nameWithOwner
            }
          }
          issueContributionsByRepository(maxRepositories: 100) {
            repository {
              nameWithOwner
            }
          }
          pullRequestContributionsByRepository(maxRepositories: 100) {
            repository {
              nameWithOwner
            }
          }
        }
  `).join("\n");

  const query = `
    query GitHubAnalytics($login: String!) {
      user(login: $login) {
        login
        name
        ${contributionFields}
      }
    }
  `;

  const response = await fetchWithAuth(API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": `${USERNAME}-analytics-action`,
    },
    body: JSON.stringify({
      query,
      variables: {
        login: USERNAME,
      },
    }),
  });

  const payload = await response.json();
  if (!response.ok || payload.errors) {
    throw new Error(JSON.stringify(payload.errors || payload, null, 2));
  }

  if (!payload.data.user) {
    throw new Error(`GitHub user not found: ${USERNAME}`);
  }

  return payload.data.user;
}

async function fetchAccessibleRepos() {
  const repos = [];
  let page = 1;
  const usingActionsToken = token === ACTIONS_TOKEN;

  while (true) {
    const url = usingActionsToken
      ? `https://api.github.com/users/${encodeURIComponent(USERNAME)}/repos?type=owner&per_page=100&page=${page}&sort=updated&direction=desc`
      : `https://api.github.com/user/repos?visibility=all&affiliation=owner,collaborator,organization_member&per_page=100&page=${page}&sort=updated&direction=desc`;
    const batch = await fetchRestJson(
      url,
      `repos page ${page}`,
    );

    if (!Array.isArray(batch) || batch.length === 0) {
      break;
    }

    repos.push(...batch);

    if (batch.length < 100) {
      break;
    }

    page += 1;
  }

  if (usingActionsToken) {
    console.warn("Using public owner repositories because the workflow GITHUB_TOKEN cannot list repositories for an authenticated user.");
  }
  console.log(`Accessible repos: ${repos.length}`);
  console.log(`Accessible private repos: ${repos.filter((repo) => repo.private).length}`);
  return repos;
}

async function fetchAuthorFilters() {
  const filters = new Set([USERNAME]);
  const viewer = await fetchRestJson("https://api.github.com/user", "current user profile", true);
  if (viewer?.login) {
    filters.add(viewer.login);
  }

  const emails = await fetchRestJson("https://api.github.com/user/emails", "current user emails", true);
  if (Array.isArray(emails)) {
    for (const email of emails) {
      if (email?.email) {
        filters.add(email.email);
      }
    }
  }

  console.log(`Author filters available: ${filters.size}`);
  return [...filters];
}

async function fetchIssueSearchCount(query) {
  const params = new URLSearchParams({ q: query, per_page: "1" });
  const payload = await fetchRestJson(`https://api.github.com/search/issues?${params}`, query, true);
  return payload?.total_count ?? 0;
}

async function fetchCommitSearchCount(queries) {
  const commitKeys = new Set();
  let highestSearchTotal = 0;

  for (const query of queries) {
    let page = 1;

    while (true) {
      const params = new URLSearchParams({
        q: query,
        per_page: "100",
        page: String(page),
      });
      const payload = await fetchRestJson(
        `https://api.github.com/search/commits?${params}`,
        `${query} page ${page}`,
        false,
        "application/vnd.github.cloak-preview+json",
      );
      highestSearchTotal = Math.max(highestSearchTotal, payload.total_count ?? 0);
      const items = Array.isArray(payload.items) ? payload.items : [];

      for (const item of items) {
        if (!item?.sha) {
          continue;
        }
        commitKeys.add(`${item.repository?.full_name || "unknown"}@${item.sha}`);
      }

      if (items.length < 100 || page >= 10) {
        break;
      }

      page += 1;
    }
  }

  return Math.max(highestSearchTotal, commitKeys.size);
}

async function fetchBranchCommitCount(repos, authorFilters) {
  const filters = [...new Set(authorFilters.map((filter) => filter.trim()).filter(Boolean))];
  const commitKeys = new Set();
  const since = new Date(Date.UTC(START_YEAR, 0, 1, 0, 0, 0)).toISOString();

  for (const repo of repos) {
    const branches = await fetchRepoBranches(repo);

    for (const branch of branches) {
      for (const author of filters) {
        let page = 1;

        while (true) {
          const params = new URLSearchParams({
            sha: branch.name,
            author,
            since,
            per_page: "100",
            page: String(page),
          });
          const commits = await fetchRestJson(
            `https://api.github.com/repos/${repoApiPath(repo)}/commits?${params}`,
            `${repo.full_name} ${branch.name} commits by ${author} page ${page}`,
            true,
          );

          if (!Array.isArray(commits) || commits.length === 0) {
            break;
          }

          for (const commit of commits) {
            if (commit?.sha) {
              commitKeys.add(`${repo.full_name}@${commit.sha}`);
            }
          }

          if (commits.length < 100 || page >= 10) {
            break;
          }

          page += 1;
        }
      }
    }
  }

  return commitKeys.size;
}

async function fetchRepoBranches(repo) {
  const branches = [];
  let page = 1;

  while (true) {
    const batch = await fetchRestJson(
      `https://api.github.com/repos/${repoApiPath(repo)}/branches?per_page=100&page=${page}`,
      `${repo.full_name} branches page ${page}`,
      true,
    );

    if (!Array.isArray(batch) || batch.length === 0) {
      break;
    }

    branches.push(...batch.filter((branch) => branch?.name));

    if (batch.length < 100 || page >= 5) {
      break;
    }

    page += 1;
  }

  if (branches.length === 0 && repo.default_branch) {
    return [{ name: repo.default_branch }];
  }

  return branches;
}

function repoApiPath(repo) {
  return String(repo.full_name)
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
}

function buildAuthorSearchQueries(authorFilters) {
  const filters = [...new Set(authorFilters.map((filter) => filter.trim()).filter(Boolean))];
  if (filters.length === 0) {
    return [`author:${USERNAME}`];
  }

  return filters
    .map((filter) => filter.includes("@") ? `author-email:${filter}` : `author:${filter}`);
}

async function fetchLanguages(repos) {
  const totals = new Map();

  for (const repo of repos) {
    if (repo.fork || !repo.languages_url) {
      continue;
    }

    const languages = await fetchRestJson(repo.languages_url, `${repo.full_name} languages`, true);
    if (!languages) {
      continue;
    }

    for (const [name, size] of Object.entries(languages)) {
      const current = totals.get(name) || {
        name,
        color: LANGUAGE_COLORS[name] || "#8b949e",
        size: 0,
      };
      current.size += Number(size) || 0;
      totals.set(name, current);
    }
  }

  const totalSize = [...totals.values()].reduce((sum, lang) => sum + lang.size, 0);
  if (totalSize === 0) {
    return [];
  }

  return [...totals.values()]
    .sort((a, b) => b.size - a.size)
    .slice(0, 8)
    .map((lang) => ({
      ...lang,
      percent: (lang.size / totalSize) * 100,
    }));
}

function validateTokenAccess(repos, authorFilters) {
  const privateRepoCount = repos.filter((repo) => repo.private).length;

  if (REQUIRE_PRIVATE_REPO_ACCESS && privateRepoCount === 0) {
    throw new Error([
      "GH_STATS_TOKEN cannot access any private repositories.",
      "The generated stats will not match your logged-in GitHub search counts.",
      "Fix: update the GH_STATS_TOKEN repository secret with a token that has access to all repositories, including private repositories.",
      "For a fine-grained token, set Repository access to All repositories and give read access to Contents, Metadata, Issues, and Pull requests.",
      "For commits made with different Git emails, also add Account permission: Email addresses read-only.",
    ].join(" "));
  }

  if (authorFilters.length === 1) {
    console.warn("Only one author filter is available. Add Email addresses read-only permission to GH_STATS_TOKEN if commits are missing.");
  }
}

async function fetchRestJson(
  url,
  context,
  optional = false,
  accept = "application/vnd.github+json",
) {
  const options = {
    headers: {
      Accept: accept,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": `${USERNAME}-analytics-action`,
    },
  };
  let response;

  for (let attempt = 0; ; attempt += 1) {
    response = await fetchWithAuth(url, options);
    if (!(await isSecondaryRateLimit(response)) || attempt >= 5) {
      break;
    }

    const retryAfter = Number(response.headers.get("retry-after"));
    const delayMs = Number.isFinite(retryAfter) && retryAfter > 0
      ? retryAfter * 1000
      : Math.min(60_000 * (2 ** attempt), 300_000);
    console.warn(`${context}: GitHub secondary rate limit; retrying in ${Math.ceil(delayMs / 1000)}s (attempt ${attempt + 1}/5).`);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }

  const body = await response.text();
  let payload = null;

  if (body) {
    try {
      payload = JSON.parse(body);
    } catch (error) {
      const message = `${context}: failed to parse JSON response (${error.message})`;
      if (optional) {
        console.warn(`Skipped ${message}`);
        return null;
      }
      throw new Error(message);
    }
  }

  if (!response.ok) {
    const message = `${context}: ${payload ? JSON.stringify(payload) : `HTTP ${response.status}`}`;
    if (optional) {
      console.warn(`Skipped ${message}`);
      return null;
    }
    throw new Error(message);
  }

  if (payload === null) {
    const message = `${context}: empty response body (HTTP ${response.status})`;
    if (optional) {
      console.warn(`Skipped ${message}`);
      return null;
    }
    throw new Error(message);
  }

  return payload;
}

function isSecondaryRateLimit(response) {
  if (response.status !== 403 && response.status !== 429) {
    return false;
  }

  if (response.headers.has("retry-after")) {
    return true;
  }

  const remaining = response.headers.get("x-ratelimit-remaining");
  if (remaining === "0") {
    return false;
  }

  // Read a clone so fetchRestJson can still report the complete final error.
  return response.clone().json()
    .then((payload) => /secondary rate limit/i.test(payload?.message || ""))
    .catch(() => false);
}

async function fetchWithAuth(url, options = {}) {
  const request = (authToken) => fetch(url, {
    ...options,
    headers: {
      ...options.headers,
      Authorization: `Bearer ${authToken}`,
    },
  });

  const response = await request(token);
  if (response.status === 401 && STATS_TOKEN && token === STATS_TOKEN) {
    throw new Error([
      "GH_STATS_TOKEN was rejected by GitHub (HTTP 401).",
      "Replace the repository Actions secret GH_STATS_TOKEN with a valid, unexpired personal access token.",
      "It must have access to the account's repositories and read access to email addresses for commit attribution.",
      "The workflow GITHUB_TOKEN cannot replace this account-level access or produce complete analytics.",
    ].join(" "));
  }

  return response;
}

function buildStats(user, searchStats, repos) {
  const contributionYears = YEARS.map(({ alias }) => user[alias]);
  const totals = sumContributionYears(contributionYears);
  const botCommitCounts = getBotCommitCountsByDate();

  const days = contributionYears
    .flatMap((contributions) => contributions.contributionCalendar.weeks)
    .flatMap((week) => week.contributionDays)
    .sort((a, b) => a.date.localeCompare(b.date));

  const cleanedDays = days.map((day) => {
    const botCount = botCommitCounts.get(day.date) || 0;
    return {
      date: day.date,
      contributionCount: Math.max(0, day.contributionCount - botCount),
    };
  });

  // Keep the displayed total identical to GitHub's contribution graph. Bot
  // commits are excluded only from streak calculations below.
  const totalContributions = totals.totalContributions;

  const streaks = calculateStreaks(cleanedDays);
  const languages = searchStats.languages;
  const totalStars = repos
    .filter((repo) => !repo.fork)
    .reduce((sum, repo) => sum + (repo.stargazers_count || 0), 0);
  const totalCommits = Math.max(
    searchStats.commits ?? 0,
    searchStats.searchCommits ?? 0,
    searchStats.branchCommits ?? 0,
    totals.totalCommitContributions,
  );
  const totalPRs = searchStats.prs ?? totals.totalPullRequestContributions;
  const totalIssues = searchStats.issues ?? totals.totalIssueContributions;

  console.log(`Commit search count: ${searchStats.searchCommits ?? searchStats.commits ?? 0}`);
  console.log(`Branch commit count: ${searchStats.branchCommits ?? 0}`);
  console.log(`GraphQL commit contributions: ${totals.totalCommitContributions}`);
  console.log(`Total commits: ${totalCommits}`);
  console.log(`Total PRs: ${totalPRs}`);
  console.log(`Total issues: ${totalIssues}`);
  console.log(`Total contributions: ${totalContributions}`);
  console.log(`Largest streak: ${streaks.largest.count} days (${streaks.largest.label})`);
  console.log(`Current streak: ${streaks.current.count} days (${streaks.current.label})`);

  return {
    username: user.login,
    totalStars,
    totalCommits,
    totalPRs,
    totalIssues,
    contributedTo: totals.contributedTo,
    totalContributions,
    currentStreak: streaks.current.count,
    currentStreakLabel: streaks.current.label,
    largestStreak: streaks.largest.count,
    largestStreakLabel: streaks.largest.label,
    longestStreak: streaks.longest.count,
    longestStreakLabel: streaks.longest.label,
    contributionPeriod: `${START_YEAR} - Present`,
    grade: calculateGrade(totalStars, totalCommits, totalPRs, totalIssues),
    languages,
    updatedAt: NOW.toISOString(),
  };
}

function sumContributionYears(contributionYears) {
  const contributedRepositories = new Set();
  const totals = contributionYears.reduce((totals, contributions) => {
    for (const field of [
      "commitContributionsByRepository",
      "issueContributionsByRepository",
      "pullRequestContributionsByRepository",
    ]) {
      for (const entry of contributions[field] || []) {
        const repositoryName = entry?.repository?.nameWithOwner;
        if (repositoryName) {
          contributedRepositories.add(repositoryName);
        }
      }
    }

    return {
      totalCommitContributions:
        totals.totalCommitContributions + contributions.totalCommitContributions,
      totalIssueContributions:
        totals.totalIssueContributions + contributions.totalIssueContributions,
      totalPullRequestContributions:
        totals.totalPullRequestContributions + contributions.totalPullRequestContributions,
      totalRepositoryContributions:
        totals.totalRepositoryContributions + contributions.totalRepositoryContributions,
      restrictedContributionsCount:
        totals.restrictedContributionsCount + contributions.restrictedContributionsCount,
      totalContributions:
        totals.totalContributions
        + contributions.contributionCalendar.totalContributions,
    };
  }, {
    totalCommitContributions: 0,
    totalIssueContributions: 0,
    totalPullRequestContributions: 0,
    totalRepositoryContributions: 0,
    restrictedContributionsCount: 0,
    totalContributions: 0,
  });

  return {
    ...totals,
    contributedTo: contributedRepositories.size,
  };
}

function calculateStreaks(days, asOfDate = NOW) {
  const sortedDays = [...days].sort((a, b) => a.date.localeCompare(b.date));
  const largest = calculateLargestStreak(sortedDays);

  if (days.length === 0) {
    return {
      current: {
        count: 0,
        label: formatRange(null, null),
      },
      largest,
      longest: {
        count: largest.count,
        label: largest.label,
      },
    };
  }

  const counts = new Map(sortedDays.map((day) => [day.date, day.contributionCount]));
  const today = getDateInTimeZone(asOfDate, DISPLAY_TIME_ZONE);
  const yesterday = shiftDateOnly(today, -1);
  const currentEnd = (counts.get(today) || 0) > 0
    ? today
    : ((counts.get(yesterday) || 0) > 0 ? yesterday : null);

  let currentCount = 0;
  let currentStart = null;

  if (currentEnd) {
    let cursor = currentEnd;
    while ((counts.get(cursor) || 0) > 0) {
      currentCount += 1;
      currentStart = cursor;
      cursor = shiftDateOnly(cursor, -1);
    }
  }

  const current = {
    count: currentCount,
    start: currentStart,
    end: currentEnd,
    label: formatRange(currentStart, currentEnd),
  };

  return {
    current: {
      count: current.count,
      label: current.label,
    },
    largest,
    longest: {
      count: largest.count,
      label: largest.label,
    },
  };
}

function calculateLargestStreak(days) {
  let currentStreak = 0;
  let currentStart = null;
  let largestStreak = 0;
  let largestStart = null;
  let largestEnd = null;

  [...days]
    .sort((a, b) => a.date.localeCompare(b.date))
    .forEach((day) => {
      if (day.contributionCount > 0) {
        if (currentStreak === 0) {
          currentStart = day.date;
        }

        currentStreak += 1;

        if (currentStreak > largestStreak) {
          largestStreak = currentStreak;
          largestStart = currentStart;
          largestEnd = day.date;
        }
      } else {
        currentStreak = 0;
        currentStart = null;
      }
    });

  return {
    count: largestStreak,
    label: largestStreak > 0 ? formatRange(largestStart, largestEnd) : "No streak yet",
  };
}

function calculateGrade(stars, commits, prs, issues) {
  const score = stars * 2 + commits + prs * 3 + issues;
  if (score >= 1000) return "S";
  if (score >= 500) return "A+";
  if (score >= 250) return "A";
  if (score >= 100) return "B+";
  return "B";
}

function renderSvg(stats) {
  const languageRows = renderLanguageRows(stats.languages);
  const languageBar = renderLanguageBar(stats.languages);

  return `<svg width="860" height="430" viewBox="0 0 860 430" fill="none" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="GitHub Analytics">
<!-- updated: ${escapeXml(stats.updatedAt)} -->
<rect x="1" y="1" width="858" height="428" fill="#0d1117" stroke="#30363d"/>
<line x1="430" y1="1" x2="430" y2="429" stroke="#30363d"/>

<rect x="16" y="20" width="392" height="155" rx="4" fill="#071126" stroke="#c9d1d9"/>
<text x="36" y="48" fill="#00aaff" font-size="15" font-weight="700" text-anchor="start" font-family="Inter, Segoe UI, Arial, sans-serif">My GitHub Statistics</text>
${statLine(76, "*", "Total Stars:", stats.totalStars)}
${statLine(96, "+", "Total Commits:", stats.totalCommits)}
${statLine(116, "PR", "Total PRs:", stats.totalPRs)}
${statLine(136, "!", "Total Issues:", stats.totalIssues)}
${statLine(156, "#", "Contributed to:", stats.contributedTo)}
<circle cx="325" cy="107" r="32" stroke="#0e4670" stroke-width="5"/>
<circle cx="325" cy="107" r="32" stroke="#00aaff" stroke-width="5" stroke-linecap="round" stroke-dasharray="172.9 201.1" transform="rotate(-90 325 107)"/>
<text x="325" y="113" fill="#ffffff" font-size="22" font-weight="800" text-anchor="middle" font-family="Inter, Segoe UI, Arial, sans-serif">${escapeXml(stats.grade)}</text>

<rect x="16" y="242" width="392" height="166" rx="4" fill="#161616"/>
<line x1="145" y1="264" x2="145" y2="388" stroke="#c9d1d9"/>
<line x1="278" y1="264" x2="278" y2="388" stroke="#c9d1d9"/>
<text x="82" y="306" fill="#ffffff" font-size="24" font-weight="800" text-anchor="middle" font-family="Inter, Segoe UI, Arial, sans-serif">${stats.totalContributions}</text>
<text x="82" y="338" fill="#ffffff" font-size="11" font-weight="600" text-anchor="middle" font-family="Inter, Segoe UI, Arial, sans-serif">Total Contributions</text>
<text x="82" y="361" fill="#8b949e" font-size="9" font-weight="400" text-anchor="middle" font-family="Inter, Segoe UI, Arial, sans-serif">${escapeXml(stats.contributionPeriod)}</text>
<circle cx="212" cy="292" r="28" stroke="#ff8c00" stroke-width="4"/>
<text x="212" y="299" fill="#ffffff" font-size="24" font-weight="800" text-anchor="middle" font-family="Inter, Segoe UI, Arial, sans-serif">${stats.currentStreak}</text>
<text x="212" y="345" fill="#ff9800" font-size="11" font-weight="700" text-anchor="middle" font-family="Inter, Segoe UI, Arial, sans-serif">Current Streak</text>
<text x="212" y="368" fill="#8b949e" font-size="9" font-weight="400" text-anchor="middle" font-family="Inter, Segoe UI, Arial, sans-serif">${escapeXml(stats.currentStreakLabel)}</text>
<text x="344" y="306" fill="#ffffff" font-size="24" font-weight="800" text-anchor="middle" font-family="Inter, Segoe UI, Arial, sans-serif">${stats.largestStreak}</text>
<text x="344" y="338" fill="#ffffff" font-size="10" font-weight="600" text-anchor="middle" font-family="Inter, Segoe UI, Arial, sans-serif">Largest Streak: ${stats.largestStreak} days</text>
<text x="344" y="361" fill="#8b949e" font-size="8" font-weight="400" text-anchor="middle" font-family="Inter, Segoe UI, Arial, sans-serif">${escapeXml(stats.largestStreakLabel)}</text>

<rect x="468" y="120" width="330" height="180" rx="4" fill="#071126" stroke="#c9d1d9"/>
<text x="492" y="154" fill="#00aaff" font-size="18" font-weight="700" text-anchor="start" font-family="Inter, Segoe UI, Arial, sans-serif">My Programming Languages</text>
${languageBar}
${languageRows}

<text x="430" y="416" fill="#8b949e" font-size="10" text-anchor="middle" font-family="Inter, Segoe UI, Arial, sans-serif">Updated by GitHub Actions on ${escapeXml(formatHumanDate(NOW))}</text>
</svg>
`;
}

function statLine(y, icon, label, value) {
  return `<text x="36" y="${y}" fill="#00ffd0" font-size="12" font-weight="700" text-anchor="start" font-family="Inter, Segoe UI, Arial, sans-serif">${escapeXml(icon)}</text>
<text x="56" y="${y}" fill="#ffffff" font-size="12" font-weight="700" text-anchor="start" font-family="Inter, Segoe UI, Arial, sans-serif">${escapeXml(label)}</text>
<text x="172" y="${y}" fill="#ffffff" font-size="12" font-weight="700" text-anchor="start" font-family="Inter, Segoe UI, Arial, sans-serif">${escapeXml(String(value))}</text>`;
}

function renderLanguageBar(languages) {
  if (languages.length === 0) {
    return `<rect x="492" y="174" width="284" height="7" fill="#30363d"/>`;
  }

  let x = 492;
  return languages.map((lang) => {
    const width = Math.max(2, (lang.percent / 100) * 284);
    const rect = `<rect x="${x.toFixed(1)}" y="174" width="${width.toFixed(1)}" height="7" fill="${escapeXml(lang.color)}"/>`;
    x += width;
    return rect;
  }).join("\n");
}

function renderLanguageRows(languages) {
  if (languages.length === 0) {
    return `<text x="492" y="205" fill="#ffffff" font-size="10" font-weight="700" text-anchor="start" font-family="Inter, Segoe UI, Arial, sans-serif">No language data yet</text>`;
  }

  return languages.map((lang, index) => {
    const col = index % 2;
    const row = Math.floor(index / 2);
    const x = col === 0 ? 496 : 638;
    const y = 201 + row * 24;
    return `<circle cx="${x}" cy="${y}" r="5" fill="${escapeXml(lang.color)}"/>
<text x="${x + 11}" y="${y + 4}" fill="#ffffff" font-size="10" font-weight="700" text-anchor="start" font-family="Inter, Segoe UI, Arial, sans-serif">${escapeXml(lang.name)} (${lang.percent.toFixed(2)}%)</text>`;
  }).join("\n");
}

function getBotCommitCountsByDate() {
  const counts = new Map();
  try {
    const stdout = execSync('git log --grep="Update GitHub analytics" --format="%cI"', { encoding: "utf8" });
    for (const line of stdout.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const date = getDateInTimeZone(new Date(trimmed), DISPLAY_TIME_ZONE);
      // Historical bot commits before the cutoff were counted by GitHub.
      // Commits after this cutoff are authored by github-actions[bot] and not counted by GitHub,
      // so deducting them would incorrectly subtract legitimate user contributions.
      if (date <= HISTORICAL_BOT_CUTOFF_DATE) {
        counts.set(date, (counts.get(date) || 0) + 1);
      }
    }
  } catch (error) {
    console.warn("Could not read bot commits from git log:", error.message);
  }
  return counts;
}

function runLargestStreakSampleTest() {
  const authorQueries = buildAuthorSearchQueries([
    "ThejanMihisara",
    "thejan@example.com",
    "ThejanMihisara",
    "",
  ]);
  const expectedAuthorQueries = ["author:ThejanMihisara", "author-email:thejan@example.com"];
  if (JSON.stringify(authorQueries) !== JSON.stringify(expectedAuthorQueries)) {
    throw new Error(`Expected commit author queries to include unique login/email filters, got '${authorQueries.join(", ")}'.`);
  }

  const sampleDays = [
    { date: "2026-01-01", contributionCount: 5 },
    { date: "2026-01-02", contributionCount: 3 },
    { date: "2026-01-03", contributionCount: 0 },
    { date: "2026-01-04", contributionCount: 2 },
    { date: "2026-01-05", contributionCount: 1 },
    { date: "2026-01-06", contributionCount: 4 },
  ];
  const emptyDays = [
    { date: "2026-01-01", contributionCount: 0 },
    { date: "2026-01-02", contributionCount: 0 },
  ];
  const sampleResult = calculateLargestStreak(sampleDays);
  const emptyResult = calculateLargestStreak(emptyDays);

  if (sampleResult.count !== 3) {
    throw new Error(`Expected sample largest streak to be 3, got ${sampleResult.count}.`);
  }

  if (emptyResult.count !== 0 || emptyResult.label !== "No streak yet") {
    throw new Error(`Expected empty largest streak to be 0 with no-streak label, got ${JSON.stringify(emptyResult)}.`);
  }

  // Test current streak when today is active
  const todayActiveResult = calculateStreaks(sampleDays, new Date("2026-01-06T12:00:00Z"));
  if (todayActiveResult.current.count !== 3) {
    throw new Error(`Expected today-active current streak to be 3, got ${todayActiveResult.current.count}.`);
  }
  if (todayActiveResult.current.label !== "Jan 4, 2026 - Jan 6, 2026") {
    throw new Error(`Expected today-active current streak label to be 'Jan 4, 2026 - Jan 6, 2026', got '${todayActiveResult.current.label}'.`);
  }

  // Test current streak when active streak ended yesterday
  const yesterdayActiveResult = calculateStreaks(sampleDays, new Date("2026-01-07T12:00:00Z"));
  if (yesterdayActiveResult.current.count !== 3) {
    throw new Error(`Expected yesterday-active current streak to be 3, got ${yesterdayActiveResult.current.count}.`);
  }
  if (yesterdayActiveResult.current.label !== "Jan 4, 2026 - Jan 6, 2026") {
    throw new Error(`Expected yesterday-active current streak label to be 'Jan 4, 2026 - Jan 6, 2026', got '${yesterdayActiveResult.current.label}'.`);
  }

  // Test broken streak (no activity today or yesterday)
  const brokenResult = calculateStreaks(sampleDays, new Date("2026-01-08T12:00:00Z"));
  if (brokenResult.current.count !== 0 || brokenResult.current.label !== "No active streak") {
    throw new Error(`Expected broken streak to be 0 / No active streak, got ${JSON.stringify(brokenResult.current)}.`);
  }

  console.log(`Largest Streak: ${sampleResult.count} days`);
  console.log(`Current Streak (today active): ${todayActiveResult.current.count} days (${todayActiveResult.current.label})`);
  console.log(`Current Streak (yesterday active): ${yesterdayActiveResult.current.count} days (${yesterdayActiveResult.current.label})`);
  console.log(`No-contribution Largest Streak: ${emptyResult.count} days`);
}

async function updateReadmeTimestamp(updatedAt) {
  const readme = await readFile("README.md", "utf8");
  const marker = `<!-- analytics-updated: ${updatedAt} -->`;
  const cacheKey = updatedAt.replace(/\D/g, "");
  const imageTag = `<img src="https://raw.githubusercontent.com/${USERNAME}/${USERNAME}/main/github-analytics.svg?v=${cacheKey}" alt="GitHub Analytics" width="860" />`;
  const imagePattern = /<img\b[^>]*src="(?:\.\/github-analytics\.svg|https:\/\/raw\.githubusercontent\.com\/[^"]+)(?:\?v=[^"]*)?"[^>]*>/;

  if (!imagePattern.test(readme)) {
    throw new Error("README.md does not contain the GitHub analytics image tag.");
  }

  const withImageCacheBust = readme.replace(imagePattern, imageTag);
  const updated = withImageCacheBust.includes("<!-- analytics-updated:")
    ? withImageCacheBust.replace(/<!-- analytics-updated: .*? -->/, marker)
    : withImageCacheBust.replace(imageTag, `${imageTag}\n ${marker}`);

  await writeFile("README.md", updated, "utf8");
}

function formatRange(start, end) {
  if (!start || !end) {
    return "No active streak";
  }
  if (start === end) {
    return formatShortDate(start);
  }
  return `${formatShortDate(start)} - ${formatShortDate(end)}`;
}

function formatShortDate(dateValue) {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${dateValue}T00:00:00Z`));
}

function formatHumanDate(date) {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: DISPLAY_TIME_ZONE,
    timeZoneName: "short",
  }).format(date);
}

function toDateOnly(date) {
  return date.toISOString().slice(0, 10);
}

function getDateInTimeZone(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const partMap = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${partMap.year}-${partMap.month}-${partMap.day}`;
}

function shiftDateOnly(dateValue, offsetDays) {
  const date = new Date(`${dateValue}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return toDateOnly(date);
}

function buildYears(startYear, endYear) {
  return Array.from({ length: endYear - startYear + 1 }, (_, index) => {
    const year = startYear + index;
    const from = new Date(Date.UTC(year, 0, 1, 0, 0, 0));
    const yearEnd = new Date(Date.UTC(year, 11, 31, 23, 59, 59));
    const to = year === endYear && yearEnd > NOW ? NOW : yearEnd;

    return {
      alias: `year${year}`,
      from: from.toISOString(),
      to: to.toISOString(),
    };
  });
}

function escapeXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

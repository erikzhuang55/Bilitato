import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import "../content/contentReleaseNotice.js";

const { version } = JSON.parse(readFileSync("manifest.json", "utf8"));
const tag = `v${version}`;
const notesFile = `release-notes/${tag}.md`;
const { RELEASE_NOTES: notices } = globalThis.BilitatoReleaseNotice;
const notice = notices[version];
const githubNotes = existsSync(notesFile) ? readFileSync(notesFile, "utf8") : "";
const noticeGroups = { feat: "新增", perf: "优化", fix: "修复" };
const githubGroups = ["新增功能", "模型与推理优化", "流式生成与结果处理", "字幕与 ASR", "兼容性与稳定性"];

if (process.argv.includes("--require-final")) {
  const missing = [];
  if (!githubNotes.trim()) missing.push(notesFile);
  if (!notice?.groups?.length) missing.push(`content/contentReleaseNotice.js (${version})`);
  if (missing.length) {
    console.error(`Release requires both final notes. Missing: ${missing.join(", ")}`);
    process.exit(1);
  }
}

function getChangeDraft() {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  const previousTag = git("tag", "--merged", "HEAD", "--sort=-version:refname")
    .split("\n").find((entry) => /^v\d+\.\d+\.\d+$/.test(entry) && entry !== tag);
  if (!previousTag) return [];

  const subjects = git("log", "--no-merges", "--format=%s", `${previousTag}..HEAD`);
  const changes = new Map();
  for (const subject of subjects.split("\n")) {
    const match = /^(feat|fix|perf)(?:\([^)]*\))?!?: (.+)$/.exec(subject);
    if (match && !/^prepare (?:v\d|release)/i.test(match[2])) {
      changes.set(match[2], noticeGroups[match[1]]);
    }
  }
  return [...changes].map(([title, group]) => ({ title, group }));
}

const changes = githubNotes.trim() && notice ? [] : getChangeDraft();
function getGitHubGroup({ title, group }) {
  if (group === "新增") return "新增功能";
  if (/字幕|转录|\b(?:subtitle|transcri\w*|asr)\b/i.test(title)) return "字幕与 ASR";
  if (/流式|总结|分段|\b(?:stream\w*|summary|segments)\b/i.test(title)) return "流式生成与结果处理";
  if (/模型|推理|\b(?:model\w*|provider\w*|reasoning)\b/i.test(title)) return "模型与推理优化";
  return "兼容性与稳定性";
}

const githubDraft = githubNotes.trim()
  ? githubNotes
  : [
      `# Bilitato ${tag}`,
      "待补充本版更新概述。",
      ...githubGroups.map((group) => {
        const titles = changes.filter((change) => getGitHubGroup(change) === group).map(({ title }) => `- ${title}`);
        return `## ${group}\n\n${titles.length ? titles.join("\n") : "- 待核对本组是否有改动。"}`;
      }),
      "## 验证\n\n- 测试和打包结果以本次 GitHub Actions 运行为准。"
    ].join("\n\n") + "\n";
const noticeSections = notice
  ? notice.groups.map(({ tag: group, items }) =>
      `## ${group}\n\n${items.map(({ title, desc }) => `- **${title}**：${desc}`).join("\n")}`)
  : Object.values(noticeGroups).map((group) => {
      const titles = changes.filter((change) => change.group === group).map(({ title }) => `- **${title}**：待补充说明。`);
      return `## ${group}\n\n${titles.length ? titles.join("\n") : "- 待核对本组是否有改动。"}`;
    });
const noticeDraft = [
  `# ${notice?.title ?? `Bilitato 已更新至 ${tag}`}`,
  notice?.subtitle ?? "待补充本版更新概述。",
  ...noticeSections,
  notice?.privacy ?? Object.values(notices)[0]?.privacy
].filter(Boolean).join("\n\n") + "\n";

const outputDir = join("dist", "release-notes", tag);
mkdirSync(outputDir, { recursive: true });
writeFileSync(join(outputDir, "github-release.md"), githubDraft);
writeFileSync(join(outputDir, "extension-notice.md"), noticeDraft);
console.log(`Release note drafts ready: ${outputDir}`);

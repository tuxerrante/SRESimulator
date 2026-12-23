import { readFile } from "fs/promises";
import { join } from "path";
import {
  DEFAULT_PLATFORM_ID,
  type PlatformId,
} from "../../../shared/types/platform";
import { getRuntimePlatformProfile } from "./platform-profiles";

const KNOWLEDGE_BASE_DIR =
  process.env.KNOWLEDGE_BASE_DIR || join(process.cwd(), "..", "knowledge_base");

const SHARED_FILES = [
  "sre-investigation-techniques.md",
] as const;

const INVESTIGATION_FILE = SHARED_FILES[0];

const cachedKnowledge = new Map<PlatformId, string>();
const cachedSections = new Map<PlatformId, KBSection[]>();
let cachedGuide: string | null = null;

export interface KBSection {
  title: string;
  content: string;
  source: string;
  keywords: string[];
}

function getKnowledgeFiles(platform: PlatformId): string[] {
  return [
    ...SHARED_FILES,
    ...getRuntimePlatformProfile(platform).knowledgeFiles,
  ];
}

export async function loadKnowledgeBase(
  platform: PlatformId = DEFAULT_PLATFORM_ID,
): Promise<string> {
  const cached = cachedKnowledge.get(platform);
  if (cached) {
    return cached;
  }

  const sections: string[] = [];

  for (const file of getKnowledgeFiles(platform)) {
    try {
      const content = await readFile(join(KNOWLEDGE_BASE_DIR, file), "utf-8");
      const label = file.replace(".md", "").replace(/-/g, " ");
      sections.push(`## ${label}\n\n${content}`);
    } catch {
      console.warn(`Could not load knowledge base file: ${file}`);
    }
  }

  const result = sections.join("\n\n---\n\n");
  cachedKnowledge.set(platform, result);
  return result;
}

const KB_TECH_TERMS: readonly string[] = [
  "etcd", "kubelet", "cri-o", "kube-apiserver", "oauth", "mco",
  "pvc", "scc", "rbac", "dns", "nsg", "hive", "pucm",
  "oomkill(?:ed)?", "crashloop(?:backoff)?", "imagepu(?:ll(?:backoff)?)?",
  "networkpolicy", "egressip", "coreDNS", "fdatasync", "webhook",
  "machine[\\s-]?config", "pull[\\s-]?secret", "cluster[\\s-]?version",
  "node[\\s-]?(?:not)?ready", "disk[\\s-]?pressure",
  "cpu[\\s-]?throttl(?:ing|e)?", "resource[\\s-]?quota", "taint(?:ed)?",
  "networking", "storage", "registry", "authentication",
  "control[\\s-]?plane", "upgrade", "install", "certificate",
  "compliance", "partition", "cosmos[\\s-]?db", "monitor", "alert",
  "operator", "deployment", "route", "ingress", "nodepool", "aks",
  "kubectl", "guest[\\s-]?cluster",
  "503", "429", "137", "410",
];

const KB_TERMS_REGEX = new RegExp(
  `\\b(?:${KB_TECH_TERMS.join("|")})\\b`,
  "gi",
);

function extractKeywords(title: string, content: string): string[] {
  const combined = `${title} ${content}`.toLowerCase();
  const techTerms = combined.match(KB_TERMS_REGEX) ?? [];
  const uniqueTerms = [...new Set(techTerms.map((term) => term.toLowerCase()))];
  return uniqueTerms;
}

function pushSection(
  sections: KBSection[],
  title: string,
  lines: string[],
  source: string,
): void {
  const body = lines.join("\n").trim();
  if (!body) return;
  sections.push({
    title,
    content: `## ${title}\n\n${body}`,
    source,
    keywords: extractKeywords(title, body),
  });
}

function parseFileIntoSections(content: string, source: string): KBSection[] {
  const lines = content.split("\n");
  const sections: KBSection[] = [];
  let currentTitle = "";
  let currentLines: string[] = [];

  for (const line of lines) {
    const headerMatch = line.match(/^(#{1,3})\s+(.+)/);
    if (headerMatch) {
      pushSection(sections, currentTitle || "Preamble", currentLines, source);
      currentTitle = headerMatch[2].trim();
      currentLines = [];
    } else {
      currentLines.push(line);
    }
  }

  pushSection(sections, currentTitle || "Preamble", currentLines, source);

  return sections;
}

export async function loadKnowledgeSections(
  platform: PlatformId = DEFAULT_PLATFORM_ID,
): Promise<KBSection[]> {
  const cached = cachedSections.get(platform);
  if (cached) {
    return cached;
  }

  const allSections: KBSection[] = [];

  for (const file of getKnowledgeFiles(platform)) {
    try {
      const content = await readFile(join(KNOWLEDGE_BASE_DIR, file), "utf-8");
      allSections.push(...parseFileIntoSections(content, file));
    } catch {
      console.warn(`Could not load knowledge base file: ${file}`);
    }
  }

  cachedSections.set(platform, allSections);
  return allSections;
}

// Query words too common to say which section a query is about.
const QUERY_STOPWORDS = new Set([
  "and", "are", "but", "can", "for", "from", "has", "its", "not", "now",
  "off", "one", "out", "ten", "than", "that", "the", "then", "this",
  "two", "was", "what", "when", "why", "with",
]);

/** Lower-case words of `text`, camelCase split ("etcdMembersDown"). */
function words(text: string): string[] {
  return text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

/** "members" and "member" compare equal; "ss" endings ("access") stay. */
function stem(word: string): string {
  return word.length > 3 && word.endsWith("s") && !word.endsWith("ss")
    ? word.slice(0, -1)
    : word;
}

/**
 * True when a query word names a title word: the same word up to a plural
 * `s`, or, from four letters, the start of it ("delete" in "Deleted").
 */
function matchesTitleWord(queryWord: string, titleWord: string): boolean {
  return (
    stem(queryWord) === stem(titleWord) ||
    (queryWord.length >= 4 && titleWord.startsWith(queryWord))
  );
}

function significantWords(text: string): string[] {
  return words(text).filter((word) => word.length > 2 && !QUERY_STOPWORDS.has(word));
}

// Most a player's message adds to any section's score: one scenario title
// word's worth.
const MAX_PLAYER_SCORE = 3;

function titleScore(titleWords: string[], queryWords: Iterable<string>, weight: number): number {
  let score = 0;
  for (const word of queryWords) {
    if (titleWords.some((titleWord) => matchesTitleWord(word, titleWord))) score += weight;
  }
  return score;
}

function keywordScore(keywords: string[], text: string, weight: number): number {
  return keywords.filter((keyword) => text.includes(keyword)).length * weight;
}

/**
 * The knowledge base sections for a turn, after the investigation
 * methodology, within `maxChars`. `queryTerms` describe the scenario: each
 * word naming a section title word (see matchesTitleWord) scores 3 per
 * occurrence, each tech term the section shares with them 2. `playerMessage`
 * is the player's latest message: each distinct word or shared tech term
 * scores 1, at most MAX_PLAYER_SCORE per section. The section the scenario
 * scores highest is always taken first, so no message can push it out; the
 * rest follow by total score, so a message only reorders sections the
 * scenario scores within MAX_PLAYER_SCORE of each other.
 */
export function queryKnowledgeSections(
  sections: KBSection[],
  queryTerms: string[],
  maxChars: number = 8000,
  playerMessage: string = "",
): string {
  const scenarioText = queryTerms.filter(Boolean).join(" ").toLowerCase();
  const scenarioWords = queryTerms.flatMap(significantWords);
  const playerText = playerMessage.toLowerCase();
  const playerWords = new Set(significantWords(playerMessage));

  const investigationSections: KBSection[] = [];
  const scoredSections: Array<{ section: KBSection; scenario: number; score: number }> = [];

  for (const section of sections) {
    if (section.source === INVESTIGATION_FILE) {
      investigationSections.push(section);
      continue;
    }

    const titleWords = words(section.title);
    const scenario =
      titleScore(titleWords, scenarioWords, 3) + keywordScore(section.keywords, scenarioText, 2);
    const player = Math.min(
      MAX_PLAYER_SCORE,
      titleScore(titleWords, playerWords, 1) + keywordScore(section.keywords, playerText, 1),
    );
    const score = scenario + player;

    if (score > 0) {
      scoredSections.push({ section, scenario, score });
    }
  }

  const top = scoredSections.reduce<(typeof scoredSections)[number] | null>(
    (best, entry) => (entry.scenario > (best?.scenario ?? 0) ? entry : best),
    null,
  );
  scoredSections.sort(
    (left, right) =>
      Number(right === top) - Number(left === top) || right.score - left.score,
  );

  const separator = "\n\n---\n\n";
  const investigationText = investigationSections
    .map((section) => section.content)
    .join("\n\n");

  if (investigationText.length >= maxChars) {
    return investigationText.slice(0, maxChars);
  }

  let remaining = maxChars - investigationText.length;
  const selectedParts: string[] = [];

  if (investigationText.length > 0) {
    selectedParts.push(investigationText);
  }

  for (const { section } of scoredSections) {
    if (remaining <= 0) break;
    const separatorCost = selectedParts.length > 0 ? separator.length : 0;
    const totalCost = section.content.length + separatorCost;
    if (totalCost <= remaining) {
      selectedParts.push(section.content);
      remaining -= totalCost;
    }
  }

  return selectedParts.join(separator);
}

const GUIDE_FILE = INVESTIGATION_FILE;

export async function loadGuideContent(): Promise<string> {
  if (cachedGuide !== null) {
    return cachedGuide;
  }

  cachedGuide = await readFile(join(KNOWLEDGE_BASE_DIR, GUIDE_FILE), "utf-8");
  return cachedGuide;
}

// ts-unused-exports:disable-next-line
export function _resetCacheForTests(): void {
  cachedKnowledge.clear();
  cachedSections.clear();
  cachedGuide = null;
}

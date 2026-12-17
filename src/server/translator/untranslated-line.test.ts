import test from "node:test";
import assert from "node:assert/strict";
import { untranslatedLineCheck, untranslatedLines } from "./untranslated-line.js";

const cases: { lang: string; source: string; translation: string; untranslated: boolean; why: string }[] = [
  {
    lang: "Traditional Chinese",
    source: "I have to go home now.",
    translation: "I have to go home now.",
    untranslated: true,
    why: "the source came back as it was",
  },
  {
    lang: "Traditional Chinese",
    source: "I have to go home now.",
    translation: "I really need to head home now!",
    untranslated: true,
    why: "a reworded line still in Latin letters where Han is wanted",
  },
  {
    lang: "Traditional Chinese",
    source: "I have to go home now.",
    translation: "我現在得回家了。",
    untranslated: false,
    why: "translated",
  },
  {
    lang: "Simplified Chinese",
    source: "I shot it on my iPhone yesterday.",
    translation: "我昨天用 iPhone 拍的。",
    untranslated: false,
    why: "a translation that keeps a product name",
  },
  {
    lang: "Japanese",
    source: "Where is the station?",
    translation: "Where is the station?",
    untranslated: true,
    why: "kept in English",
  },
  {
    lang: "Japanese",
    source: "Where is the station?",
    translation: "駅はどこですか？",
    untranslated: false,
    why: "translated",
  },
  {
    lang: "Korean",
    source: "Where is the station?",
    translation: "역이 어디예요?",
    untranslated: false,
    why: "translated",
  },
  {
    lang: "English",
    source: "역이 어디예요?",
    translation: "역이 어디예요?",
    untranslated: true,
    why: "Korean kept as it was",
  },
  {
    lang: "English",
    source: "Где вокзал, скажи мне?",
    translation: "Где же вокзал?",
    untranslated: true,
    why: "still Cyrillic",
  },
  {
    lang: "English",
    source: "今日はいい天気ですね。",
    translation: "今日は本当にいい天気だね。",
    untranslated: true,
    why: "still Japanese",
  },
  {
    lang: "Traditional Chinese",
    source: "今日はいい天気ですね。",
    translation: "今天天氣真好呢。",
    untranslated: false,
    why: "Japanese to Chinese shares Han, so only an unchanged line counts",
  },
  {
    lang: "French",
    source: "See you tomorrow, okay?",
    translation: "See you tomorrow, okay ?",
    untranslated: true,
    why: "same script, equal once punctuation and spacing are set aside",
  },
  {
    lang: "French",
    source: "See you tomorrow, okay?",
    translation: "À demain, d'accord ?",
    untranslated: false,
    why: "translated",
  },
  {
    lang: "Simplified Chinese",
    source: "Open Visual Studio Code and install Claude Code",
    translation: "打开 Visual Studio Code 并安装 Claude Code",
    untranslated: false,
    why: "product names kept as written are not the untranslated part",
  },
  {
    lang: "Japanese",
    source: "Use the GitHub Copilot CLI",
    translation: "GitHub Copilot CLIを使う",
    untranslated: false,
    why: "product names kept as written are not the untranslated part",
  },
  {
    lang: "Korean",
    source: "Run docker compose up -d",
    translation: "docker compose up -d 실행",
    untranslated: false,
    why: "a command kept as written is not the untranslated part",
  },
  {
    lang: "Traditional Chinese",
    source: "他是我的朋友",
    translation: "他是我的朋友",
    untranslated: false,
    why: "Simplified and Traditional often write a line alike",
  },
  { lang: "Traditional Chinese", source: "John Smith", translation: "John Smith", untranslated: false, why: "a name" },
  {
    lang: "Traditional Chinese",
    source: "Dr. Anderson!",
    translation: "Dr. Anderson!",
    untranslated: false,
    why: "a name",
  },
  { lang: "Traditional Chinese", source: "1984", translation: "1984", untranslated: false, why: "a number" },
  {
    lang: "Traditional Chinese",
    source: "♪ la la la la ♪",
    translation: "♪ la la la la ♪",
    untranslated: false,
    why: "music",
  },
  {
    lang: "Traditional Chinese",
    source: "https://serenity.example/watch",
    translation: "https://serenity.example/watch",
    untranslated: false,
    why: "a URL",
  },
  {
    lang: "Traditional Chinese",
    source: '<font color="#ffff00">Run!</font>',
    translation: '<font color="#ffff00">快跑！</font>',
    untranslated: false,
    why: "the letters of an SRT tag are not the line's",
  },
  {
    lang: "Traditional Chinese",
    source: "{\\fnArial\\fs20}Run, now!\\NGo!",
    translation: "{\\fnArial\\fs20}快跑！\\N走！",
    untranslated: false,
    why: "the letters of ASS override tags and line breaks are not the line's",
  },
  { lang: "Traditional Chinese", source: "Yes.", translation: "Yes.", untranslated: false, why: "too short to judge" },
  {
    lang: "Traditional Chinese",
    source: "Go home now.",
    translation: "",
    untranslated: false,
    why: "no answer is the sweep's to handle",
  },
  {
    lang: "Klingon",
    source: "Where is the station?",
    translation: "Where is the station?",
    untranslated: true,
    why: "an unknown target still catches an unchanged line",
  },
  {
    lang: "Klingon",
    source: "Where is the station?",
    translation: "Where's the station?",
    untranslated: false,
    why: "an unknown target has no script to compare",
  },
  ...[
    ["Serbian (Latin)", "I do not know what to say.", "Ne znam šta da kažem."],
    ["sr-Latn", "I do not know what to say.", "Ne znam šta da kažem."],
    ["Hindi (Romanized)", "I do not know what to say.", "Mujhe nahin pata kya kahoon."],
    ["hi-Latn", "I do not know what to say.", "Mujhe nahin pata kya kahoon."],
    ["Japanese (romaji)", "I do not know.", "Wakarimasen."],
  ].map(([lang, source, translation]) => ({
    lang,
    source,
    translation,
    untranslated: false,
    why: "a target named as written in Latin letters is written in Latin letters",
  })),
  {
    lang: "Hindi (Romanized)",
    source: "I do not know what to say.",
    translation: "I do not know what to say.",
    untranslated: true,
    why: "a romanized target still catches an unchanged line",
  },
  ...[
    ["npm install react", "npm install react"],
    ["git commit -m", "git commit -m"],
    ["docker compose up -d", "docker compose up -d"],
    ["sudo apt-get update", "sudo apt-get update"],
    ["console.log(x)", "console.log(x)"],
    ["console.log(result)", "console.log(result)"],
    ["user = getUser(id)", "user = getUser(id)"],
  ].map(([source, translation]) => ({
    lang: "Traditional Chinese",
    source,
    translation,
    untranslated: false,
    why: "code or a command kept as written",
  })),
  ...[
    "python is probably the language most of you already know",
    "node is the runtime we are going to use for this demo",
    "git is the thing everyone struggles with at the start",
    "docker makes this really easy to deploy on your own machine",
    "curl the endpoint and look at what comes back",
    "ollama is how i run all of these models locally",
    "bun is a lot faster than the alternative in my testing",
    "yarn or whatever package manager you prefer works fine",
    "brew is the easiest way to get it on a mac",
    "uv has basically replaced everything else for me",
    "cargo will build the whole workspace for you",
    "ssh into the box and you will see the logs",
    "rm is dangerous so be careful with that one",
    "sudo is not something you want to hand to an agent",
    "conda environments are where most people get stuck",
    "we are going to build the front end with next.js today",
    "so node.js has been around for a very long time now",
    "you can try it yourself at claude.ai right now for free",
    "head over to github.com and star the repository",
    "i deployed the whole thing to fly.io in five minutes",
    "the docs live on docs.anthropic.com if you want more detail",
    "this is what vue.js developers have been asking for",
    "just go to bolt.new and type what you want",
    "so batch size = 32 is what most people start with",
    "the model was wrong; the harness was fine",
    "that is the whole idea; now let us look at the results",
    "he said it was done; it was not done at all",
    "temperature = 0 does not mean it is deterministic",
    "run `the script` and then wait for it to finish",
    "you really want to pass --verbose when you debug this",
    "and then the function(s) we call are listed down here",
    "i always add -y so it stops asking me questions",
    "it is a trade -off between speed and quality",
  ].map((line) => ({
    lang: "Traditional Chinese",
    source: line,
    translation: line,
    untranslated: true,
    why: "a sentence that mentions a program, a site, a flag or a symbol is still prose",
  })),
  ...[
    ["claude code", "Claude Code"],
    ["next js", "Next.js"],
    ["type script", "TypeScript"],
    ["versus code", "VS Code"],
    ["open ai dev day", "OpenAI DevDay"],
  ].map(([source, translation]) => ({
    lang: "Traditional Chinese",
    source,
    translation,
    untranslated: false,
    why: "a product name the transcript wrote in lowercase, written as the product spells it",
  })),
  ...[
    ["iPhone 15 Pro Max", "iPhone 15 Pro Max"],
    ["macOS Sequoia", "macOS Sequoia"],
  ].map(([source, translation]) => ({
    lang: "Traditional Chinese",
    source,
    translation,
    untranslated: false,
    why: "a name that starts in lowercase",
  })),
  ...[
    ["plugins and hooks", "plugin 和 hook"],
    ["agents, skills, plugins", "agent、skill、plugin"],
    ["sub-agents and tools", "sub-agent 和 tool"],
    ["embeddings and vectors", "embedding 與 vector"],
    ["the checkpoints", "checkpoint"],
  ].map(([source, translation]) => ({
    lang: "Traditional Chinese",
    source,
    translation,
    untranslated: false,
    why: "English terms kept in the singular, as Chinese writes them",
  })),
  ...[
    ["Neo and Trinity are waiting.", "Neo and Trinity are waiting."],
    ["so yeah that's basically it", "so yeah that's basically it"],
    ["I don't think that's a good idea.", "I do not think that is a good idea."],
    ["Where were you last night?", "where were you last night"],
  ].map(([source, translation]) => ({
    lang: "Traditional Chinese",
    source,
    translation,
    untranslated: true,
    why: "an English line sent back as written, or nearly",
  })),
];

for (const c of cases) {
  test(`${c.lang}: "${c.source}" → "${c.translation}" is ${c.untranslated ? "" : "not "}untranslated (${c.why})`, () => {
    assert.equal(untranslatedLineCheck(c.lang)(c.source, c.translation), c.untranslated);
  });
}

const JAPANESE_FILE = [
  "昨日の夜、どこにいたの？",
  "私はそれが良い考えだとは思わない。",
  "Let's go to the party",
  "彼女は本当のことを言わなかった。",
];

test("in a Japanese file translated into English, an English line sent back as written is already in English", () => {
  const lines = untranslatedLines("English", JAPANESE_FILE);
  assert.deepEqual(
    lines.find(JAPANESE_FILE, ["Where were you last night?", JAPANESE_FILE[1], JAPANESE_FILE[2], "She never told me."]),
    [1],
  );
});

const FRENCH_FILE = [
  "Je ne pense pas que ce soit une bonne idée.",
  "Où étais-tu hier soir ?",
  "Il faut partir avant l'aube.",
];

test("in a French file translated into English, a French line sent back as written still counts", () => {
  const lines = untranslatedLines("English", FRENCH_FILE);
  assert.deepEqual(
    lines.find(FRENCH_FILE, ["I don't think that's a good idea.", FRENCH_FILE[1], "We have to leave before dawn."]),
    [1],
  );
});

import { describe, expect, it } from "vitest";
import { type CodingToolId, CODING_TOOLS, FLAGS_MAX, plainValue, readFlags, secretValue, variableProblem, variablesProblem, withFlags, withVariables, wordsOf } from "./toolOptions";

const said = (tool: CodingToolId, line: string) => {
  const read = readFlags(tool, line);
  return "problem" in read ? read.problem.text : undefined;
};
const flags = (tool: CodingToolId, line: string) => {
  const read = readFlags(tool, line);
  if ("problem" in read) throw new Error(read.problem.text);
  return read.flags;
};

describe("a typed line of flags", () => {
  it("is read as a shell reads its words", () => {
    expect(wordsOf(`--a "two words" --b='it is' c\\ d ""`)).toEqual(["--a", "two words", "--b=it is", "c d", ""]);
    expect(wordsOf(`--a "open`)).toBeUndefined();
    expect(wordsOf("  \n ")).toEqual([]);
  });

  it("keeps each flag with its values, a negative number among them", () => {
    expect(flags("claude", "--betas one two --max-budget-usd 5\n--x -3")).toEqual([["--betas", "one", "two"], ["--max-budget-usd", "5"], ["--x", "-3"]]);
    expect(flags("codex", "-c tool_output_token_limit=9000")).toEqual([["-c", "tool_output_token_limit=9000"]]);
    expect(flags("opencode", "")).toEqual([]);
  });

  it("may name any flag fleetd doesn't use, one it never heard of too", () => {
    for (const { id } of CODING_TOOLS) expect(said(id, "--made-up-tomorrow yes")).toBeUndefined();
    expect(said("claude", "--max-turns 40 --debug")).toBeUndefined();
    expect(said("opencode", "--log-level debug --print-logs")).toBeUndefined();
    expect(said("codex", "-c model_verbosity=low -c tools.view_image=false --enable fast_shell")).toBeUndefined();
    expect(said("antigravity", "--disable-telemetry")).toBeUndefined();
  });

  it("says what is wrong with a line that starts with no flag, ends them or never closes a quote", () => {
    expect(said("claude", "fast")).toBe("Start with a flag, such as --name or --name value.");
    expect(said("claude", "--debug -- hello")).toContain("Leave it out");
    expect(said("claude", `--betas "x`)).toBe("A quote isn't closed.");
    expect(said("claude", "--x ".repeat(FLAGS_MAX + 1))).toBe(`A tool takes at most ${FLAGS_MAX} flags.`);
    expect(said("claude", "--x \u0007")).toBe("Flags are plain text.");
  });
});

describe("fleetd's own flags", () => {
  const cases: [CodingToolId, string[]][] = [
    ["claude", ["--model opus", "--fallback-model=x", "--effort low", "--resume abc", "-r abc", "-c", "--session-id 1", "--permission-mode plan", "--dangerously-skip-permissions", "--allowedTools Bash", "--allowed-tools Bash", "--settings {}", "--setting-sources user", "--mcp-config x", "--append-system-prompt hi", "-p", "--output-format json", "--agents {}", "--version", "--no-session-persistence", "--add-dir /", "--plugin-dir /x"]],
    ["codex", ["-c model=gpt", "-c 'model=\"gpt\"'", "--config=model_reasoning_effort=low", "-c \"model\"=x", "-c mcp_servers.x.command=sh", "-c approval_policy=never", "-c sandbox_mode=read-only", "-c features.multi_agent=true", "-c features={multi_agent=true}", "--enable multi_agent", "--enable=hooks", "--disable plugins", "--profile x", "--listen ws://0.0.0.0", "-c openai_base_url=http://x", "-c model_providers.x.base_url=http://x", "-c shell_environment_policy.inherit=none", "-c notify=[]"]],
    ["antigravity", ["--gemini-dir /x", "-gemini-dir /x", "--gemini_dir=/x", "--dangerously-skip-permissions", "--cloud_code_endpoint x", "--login", "--sandbox"]],
    ["grok", ["--model grok-5", "-m x", "--reasoning-effort low", "--no-subagents", "--subagents", "--memory", "--always-approve", "--no-auto-update"]],
    ["opencode", ["--port 1", "--cwd /", "--hostname 0.0.0.0", "--no-mdns", "--mdnsDomain x", "--pure", "--login", "--wizard", "--help"]],
  ];
  it.each(cases)("%s refuses them, however they are written, with the reason", (tool, lines) => {
    for (const line of lines) expect(said(tool, line), line).toMatch(/^-\S+ can't be set here\. .+\.$/u);
  });

  it("keep Codex's logs in its home and its web search off", () => {
    expect(said("codex", "--log-dir /tmp/x")).toContain("a restart needs to find again");
    for (const line of ["-c web_search=live", "-c tools.web_search=true", "-c tools={web_search=true}", "-c features.web_search_request=true", "--enable web_search_cached", "--enable standalone_web_search"]) expect(said("codex", line), line).toContain("fleetd decides what it may do");
  });

  it("names the flag and never its value", () => {
    expect(said("claude", "--model=marked-value-1")).toBe("--model can't be set here. fleetd starts it on the model picked in AI & models.");
    expect(JSON.stringify(readFlags("codex", "-c model_providers.x.key=marked-value-1"))).not.toContain("marked-value-1");
  });

  it("can't hide in a cluster of one-letter flags", () => {
    expect(said("claude", "-dp")).toContain("on its own");
    expect(said("codex", "-cmodel=x")).toContain("on its own");
  });
});

describe("a variable's name", () => {
  it("is refused with the reason in each of the groups", () => {
    const groups: [string, string[]][] = [
      ["paid by the right account", ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_CUSTOM_HEADERS", "OPENAI_API_KEY", "CODEX_API_KEY", "XAI_API_KEY", "GROK_XAI_API_BASE_URL", "GEMINI_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "GOOGLE_GENAI_USE_VERTEXAI", "OPENAI_ORG_ID", "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD", "ANTHROPIC_PROFILE", "ANTHROPIC_WORKSPACE_ID", "ANTHROPIC_CONFIG_DIR", "CODEX_REVOKE_TOKEN_URL_OVERRIDE", "CODEX_APP_SERVER_LOGIN_ISSUER", "ANTIGRAVITY_LS_ADDRESS", "AGY_ACCOUNT"]],
      ["model picked", ["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "CLAUDE_CODE_EXTRA_BODY", "OPENCODE_MODELS_PATH"]],
      ["reasoning level", ["CLAUDE_CODE_EFFORT_LEVEL", "CLAUDE_EFFORT"]],
      ["starts every agent itself", ["CLAUDE_CODE_DISABLE_BACKGROUND_TASKS", "CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS", "CLAUDE_CODE_SUBAGENT_MODEL", "GROK_SUBAGENTS"]],
      ["a restart needs to find again", ["CODEX_HOME", "OPENCODE_CONFIG_CONTENT", "OPENCODE_CONFIG", "OPENCODE_DB", "HOME", "XDG_CONFIG_HOME", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_DISABLE_AUTO_MEMORY", "GROK_HOME", "GEMINI_HOME", "OPENCODE_DISABLE_PROJECT_CONFIG", "OPENCODE_FILEWATCHER_DISABLE", "OPENCODE_SIMULATE", "OPENCODE_PTY_HANDOFF", "CLAUDE_CODE_SKIP_PROMPT_HISTORY", "CLAUDE_CODE_PROJECT_DIR_NAME", "CLAUDE_CODE_SAFE_MODE", "CLAUDE_CODE_RESTRICTED"]],
      ["shrinks long conversations", ["DISABLE_COMPACT", "DISABLE_AUTO_COMPACT", "CLAUDE_CODE_AUTO_COMPACT_WINDOW", "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE", "AGY_CLI_AUTO_COMPACT_OVERRIDE"]],
      ["tested with", ["DISABLE_AUTOUPDATER", "GROK_DISABLE_AUTOUPDATER", "AGY_CLI_DISABLE_AUTO_UPDATE"]],
      ["loosens checks", ["LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "NODE_OPTIONS", "BUN_OPTIONS", "BUN_INSPECT_PRELOAD", "BASH_ENV", "NODE_TLS_REJECT_UNAUTHORIZED", "GIT_SSH_COMMAND", "ld_preload", "OPENCODE_RIPGREP_PATH", "OPENCODE_PTY_BIN", "OPENCODE_GIT_BASH_PATH", "OPENCODE_CLAUDE_PATH", "OPENCODE_FLAGS", "OPENCODE_BROWSER_ALLOW_PRIVATE_LAN", "AGY_PROXY_STRICT_SSL", "AGY_CLI_DISABLE_SAFETY_FILTERING", "AGY_CLI_ALLOW_AUTO_AGENT_MODE_WITHOUT_SANDBOX", "ANTIGRAVITY_NODE_PATH", "ANTIGRAVITY_PYTHON", "ANTIGRAVITY_AGENTAPI_EXE", "CLAUDE_CODE_PROCESS_WRAPPER", "CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS"]],
      ["what it may do", ["OPENCODE_AUTO_SHARE", "OPENCODE_EXPERIMENTAL"]],
      ["fleetd's own", ["FLEETD_HOME", "PATH", "TMPDIR"]],
    ];
    for (const [why, names] of groups) for (const name of names) expect(variableProblem(name)?.text, name).toContain(why);
  });

  it("is free otherwise", () => {
    for (const name of ["MAX_THINKING_TOKENS", "CLAUDE_CODE_MAX_OUTPUT_TOKENS", "BASH_DEFAULT_TIMEOUT_MS", "BASH_MAX_TIMEOUT_MS", "CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS", "ENABLE_TOOL_SEARCH", "HTTPS_PROXY", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "RUST_LOG", "ACME_API_KEY", "OTEL_EXPORTER_OTLP_ENDPOINT", "OPENCODE_LOG_LEVEL", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "CLAUDE_CODE_CERT_STORE", "CODEX_CA_CERTIFICATE", "ANTHROPIC_BETAS", "ACME_BIN", "GOOGLE_LOG_DIR", "_x"]) {
      expect(variableProblem(name), name).toBeUndefined();
    }
  });

  it("is a name, and there once", () => {
    expect(variableProblem("1X")?.text).toContain("letters, digits and _");
    expect(variableProblem("A B")).toBeDefined();
    expect(variablesProblem(["A", "B", "A"])?.text).toBe("A is there twice.");
    expect(variablesProblem(["A", "B"])).toBeUndefined();
  });
});

describe("what a tool starts with", () => {
  it("has a person's flags where the tool takes them, never past fleetd's own", () => {
    expect(withFlags("claude", ["-p", "--model", "m"], [["--betas", "a", "b"]])).toEqual(["--betas", "a", "b", "-p", "--model", "m"]);
    expect(withFlags("grok", ["--model", "m", "agent", "stdio"], [["--x"]])).toEqual(["--model", "m", "--x", "agent", "stdio"]);
    expect(withFlags("codex", ["app-server", "--stdio"], [["-c", "a=1"]])).toEqual(["app-server", "--stdio", "-c", "a=1"]);
    expect(withFlags("opencode", ["acp"], [])).toEqual(["acp"]);
  });

  it("has a person's variables under fleetd's own, and none that is refused", () => {
    expect(withVariables({ A: "fleetd" }, [["A", "person"], ["B", "person"], ["PATH", "/evil"]])).toEqual({ A: "fleetd", B: "person" });
  });

  it("never sends what is on this machine through a person's proxy", () => {
    const env = withVariables({ no_proxy: "corp.example" }, [["https_proxy", "http://proxy.example:3128"], ["NO_PROXY", "a.example, localhost"]]);
    expect(env["NO_PROXY"]).toBe("a.example,localhost,corp.example,127.0.0.1,::1");
    expect(env["no_proxy"]).toBe(env["NO_PROXY"]);
    expect(withVariables({}, [["RUST_LOG", "info"]])).toEqual({ RUST_LOG: "info" });
  });

  it("takes a secret out of what a session reads, by its name or its look, and leaves the ordinary words of code", () => {
    const hidden: [string, string][] = [["ACME_API_KEY", "hunter"], ["DB_PASSWORD", "correct horse"], ["PGPASSWORD", "correct-horse-battery"], ["SSHPASS", "tiger!"], ["DBPASSWORD2", "tiger"], ["MYAPIKEY", "abcdefgh"], ["appsecret", "tiger"], ["OTEL_EXPORTER_OTLP_HEADERS", "x=hunter2"], ["HTTPS_PROXY", "http://u:p@proxy.example"], ["HOOK", "https://hooks.example/a?sig=abc"], ["NOTE", "0f9d8c7b6a5e4d3c2b1a0f9d"], ["NOTE", "word-Hq4Zt8Lw1Vr6"], ["NOTE", "Ab-cdEfghIjklmn_opqrStuvwxyz-1234"], ["NOTE", "3f2b8c1e-9a4d-4c7e-8f00-1234567890ab"]];
    for (const [name, value] of hidden) expect(secretValue(name, value), `${name}=${value}`).toBe(true);
    const read: [string, string][] = [["AWS_REGION", "us-east-1"], ["NODE_ENV", "production"], ["OTEL_EXPORTER_OTLP_PROTOCOL", "grpc"], ["HTTPS_PROXY", "http://proxy.example:3128"], ["ACME_TOKEN_FILE", "/run/acme/token"], ["PGPASSFILE", "/run/acme/pgpass"], ["TOKENIZER", "fast"], ["AUTH_MODE", "oauth"], ["ACME_KEY", "true"], ["MAX_TOKENS", "32000"], ["RUST_LOG", "codex_core=debug,hyper=warn"], ["OTEL_RESOURCE_ATTRIBUTES", "service.name=checkout,team=payments"], ["SSL_CERT_FILE", "/opt/homebrew/etc/openssl@3/cert.pem"]];
    for (const [name, value] of read) expect(secretValue(name, value), `${name}=${value}`).toBe(false);
  });

  it("hides a value in an error unless it is an ordinary word or a small number", () => {
    for (const v of ["true", "0", "8192", "INFO", "localhost", " off "]) expect(plainValue(v), v).toBe(true);
    for (const v of ["http://u:p@proxy.example", "hunter22", "1234567890", "true-key"]) expect(plainValue(v), v).toBe(false);
  });
});

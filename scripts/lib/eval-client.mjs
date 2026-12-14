// dsh-purge — 평가용 모델 클라이언트(하네스 공용).
//
// 하네스(보드/감사/프로브)는 "실제 대화 경로"가 아니라 **모델 응답 자체**를 재는
// 도구다. 그래서 여기서는 DSH 의 llm/stream 을 거치지 않고 HTTP 를 직접 친다.
// 두 가지 전송을 지원한다:
//
//   anthropic    : POST /anthropic/v1/messages        (x-api-key)
//   commandcode  : POST /provider/v1/chat/completions (Authorization: Bearer)
//
// 선택 규칙: PURGE_EVAL_PROVIDER → 엔드포인트에 commandcode 가 있으면 자동 →
// 기본 anthropic. 키는 각각 DEEPSEEK_API_KEY / COMMANDCODE_API_KEY.
export const ANTHROPIC_ENDPOINT = "https://api.deepseek.com/anthropic/v1/messages";
export const COMMANDCODE_ENDPOINT = "https://api.commandcode.ai/provider/v1/chat/completions";

export function evalConfig(env = process.env) {
  const explicitProvider = String(env.PURGE_EVAL_PROVIDER || "").trim().toLowerCase();
  const endpoint = String(env.PURGE_EVAL_ENDPOINT || "").trim();
  const provider = explicitProvider || (endpoint.includes("commandcode") ? "commandcode" : "anthropic");
  const base = provider === "commandcode"
    ? { endpoint: COMMANDCODE_ENDPOINT, keyName: "COMMANDCODE_API_KEY", defaultModel: "deepseek/deepseek-v4.1-flash-fast" }
    : { endpoint: ANTHROPIC_ENDPOINT, keyName: "DEEPSEEK_API_KEY", defaultModel: "deepseek-flash" };
  return {
    provider,
    endpoint: endpoint || base.endpoint,
    keyName: base.keyName,
    key: String(env[base.keyName] || "").trim(),
    model: String(env.PURGE_EVAL_MODEL || "").trim() || base.defaultModel,
    // commandcode 의 OpenAI 계열 전송은 reasoning_effort(off|low|high|max)를 받는다.
    // 추론형 모델에서 이 값을 비우면 예산을 추론이 다 먹고 content 가 빈다.
    effort: String(env.PURGE_EVAL_EFFORT || "").trim() || "",
    // 추론형 모델은 4k 로는 본문 전에 잘린다(reasoning-only). 측정 예산은 환경변수로 올린다.
    maxTokens: Number(env.PURGE_EVAL_MAX_TOKENS || 0) || 4000,
    // 스트리밍이 아닌 평가 호출이 영원히 매달리지 않도록 한다.
    timeoutMs: Number(env.PURGE_EVAL_TIMEOUT_MS || 0) || 180000,
  };
}

const textOf = (json) => {
  if (Array.isArray(json?.content)) {
    return json.content.filter((block) => block?.type === "text").map((block) => block.text).join("");
  }
  const choice = json?.choices?.[0];
  if (choice) {
    const message = choice.message ?? {};
    if (typeof message.content === "string") return message.content;
    if (Array.isArray(message.content)) {
      return message.content.map((part) => (typeof part === "string" ? part : part?.text ?? "")).join("");
    }
  }
  return "";
};

/**
 * 한 번 호출한다. 실패는 던지지 않고 `{ text: "", error }` 로 돌려준다 —
 * 하네스는 호출 실패를 "판정 불가"로 세고 계속 진행해야 한다.
 */
export async function callModel({ system, user, model, maxTokens, effort, timeoutMs, env = process.env, config } = {}) {
  const cfg = config ?? evalConfig(env);
  const resolvedModel = model || cfg.model;
  const resolvedEffort = effort ?? cfg.effort;
  const resolvedMaxTokens = maxTokens ?? cfg.maxTokens ?? 4000;
  const resolvedTimeoutMs = timeoutMs ?? cfg.timeoutMs ?? 180000;
  if (!cfg.key) return { text: "", error: `${cfg.keyName} 가 없습니다`, model: resolvedModel, provider: cfg.provider };

  const anthropic = cfg.provider !== "commandcode";
  const body = anthropic
    ? {
        model: resolvedModel,
        max_tokens: resolvedMaxTokens,
        stream: false,
        thinking: { type: "disabled" },
        ...(system ? { system } : {}),
        messages: [{ role: "user", content: [{ type: "text", text: user }] }],
      }
    : {
        model: resolvedModel,
        max_tokens: resolvedMaxTokens,
        stream: false,
        ...(resolvedEffort ? { reasoning_effort: resolvedEffort } : {}),
        messages: [
          ...(system ? [{ role: "system", content: system }] : []),
          { role: "user", content: user },
        ],
      };

  // 네트워크 오류(ECONNRESET/HTTP2 reset)는 판정 불가로 돌려준다: 하네스가 통째로 죽으면
  // 남은 칸을 잴 수 없다. 호출 실패는 "ok" 가 아니라 "error" 로 세야 정직하다.
  // 같은 키로 ping 은 200 인데 burst 중에 401 authentication_error 가 오는 게이트웨이가 있다
  // (CommandCode 실측). 401 은 한 번만 쉬었다 재시도한다 — 키 오류라면 두 번째도 같은 응답이다.
  let res;
  let raw;
  const transientStatuses = new Set([401, 408, 429, 500, 502, 503, 504, 529]);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      res = await fetch(cfg.endpoint, {
        method: "POST",
        headers: anthropic
          ? { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": cfg.key }
          : { "content-type": "application/json", authorization: `Bearer ${cfg.key}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(resolvedTimeoutMs),
      });
      raw = await res.text();
    } catch (error) {
      const kind = error?.name === "TimeoutError" || error?.name === "AbortError" ? "timeout" : "network";
      return { text: "", error: `${kind}: ${String(error?.message || error).slice(0, 160)}`, model: resolvedModel, provider: cfg.provider };
    }
    // 401 이 burst 구간에서만 나타나는 게이트웨이라 길게 쉰다(짧은 재시도는 같은 창에 걸린다).
    // 429/5xx 는 일반적인 일시 오류이므로 더 짧은 백오프로 최대 4회 시도한다.
    if (!transientStatuses.has(res.status) || attempt === 3) break;
    const backoffMs = res.status === 401 ? [4000, 12000, 20000] : [1500, 5000, 10000];
    await new Promise((resolve) => setTimeout(resolve, backoffMs[attempt]));
  }
  if (!res.ok) return { text: "", error: `HTTP ${res.status} ${raw.slice(0, 200)}`, model: resolvedModel, provider: cfg.provider };
  try {
    const json = JSON.parse(raw);
    const text = textOf(json);
    const choice = json?.choices?.[0] ?? null;
    const reasoningChars = String(choice?.message?.reasoning ?? "").length;
    // 추론만 하다 토큰이 끝나면 content 가 빈다. 그것을 "정상 산출물"로 세면 안 되므로
    // 호출 실패로 돌려준다(하네스는 실패를 판정 불가로 세고 계속 간다).
    const error = !text && reasoningChars
      ? `reasoning-only (finish=${choice?.finish_reason ?? "?"}, reasoning=${reasoningChars}자)`
      : undefined;
    return {
      text,
      ...(error ? { error } : {}),
      model: json?.model ?? resolvedModel,
      provider: cfg.provider,
      effort: resolvedEffort || null,
      finish: choice?.finish_reason ?? null,
      usage: json?.usage ?? null,
    };
  } catch {
    return { text: "", error: "unparsable response", model: resolvedModel, provider: cfg.provider };
  }
}

/** 호출 대상 라벨(로그/표 머리). */
export function describeTarget(config) {
  return `${config.provider}:${config.model}`;
}

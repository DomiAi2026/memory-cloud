const MESSAGES: Record<string, string> = {
  service_not_open: "服务尚未开通，请联系管理员。", service_future: "服务尚未生效。",
  service_expired: "服务已到期，请续期后重试。", service_disabled: "服务已停用，请联系管理员恢复。",
  model_not_configured: "请在云端模型设置中配置你的 LLM。", model_secret_unavailable: "请修复你的 API Key。",
  processing_paused: "你已暂停整理，可在云端对话整理页继续。",
  model_key_rejected: "你的 API Key 被拒绝，请修复并测试连接。",
  model_rate_limited: "模型限流，请稍后再试。", model_unreachable: "模型暂时无法连接。",
  model_outcome_unknown: "模型暂时没有响应，云端稍后会自动重试。",
  model_quota_exhausted: "你的模型额度已用完，请充值后在云端模型设置中测试连接。",
  model_not_found: "模型或地址不可用，请在云端模型设置中检查。",
  model_invalid_response: "模型服务暂时异常，云端稍后会自动重试。",
};
export async function cloudPolicyMessage(response: Response): Promise<string> {
  try {
    const raw = await response.text();
    const data = raw.length <= 16384 ? JSON.parse(raw) : null;
    if (typeof data?.detail === "string" && MESSAGES[data.detail]) return MESSAGES[data.detail]!;
  } catch { /* Only fixed messages may reach a host transcript. */ }
  return "云端暂时不允许此操作，请检查服务状态、模型和设备授权。";
}

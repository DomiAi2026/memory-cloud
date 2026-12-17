/**
 * 云端设备授权（RFC 8628 风格的 Device Authorization Grant）。
 *
 * 流程与它对应的服务端实现（memhub/apps/server/src/hymem_server/devices.py）：
 *
 *   POST /api/v1/device/code   {name, platform}
 *     -> {device_code, user_code, verification_uri, expires_in, interval}
 *   用户去 verification_uri 确认
 *   POST /api/v1/device/token  {device_code}
 *     -> 428 authorization_pending  等待
 *     -> 403 access_denied          用户拒绝
 *     -> 410 expired_token          过期或已被消费
 *     -> 200 {device_token, device_id}
 *
 * 三种失败对应三种用户体验，不能混成一句"登录失败"。
 */

export type LoginPhase =
  | { phase: "waiting"; userCode: string; verificationUri: string; remainingMs: number }
  | { phase: "success"; deviceId: string; deviceToken: string }
  | { phase: "denied" }
  | { phase: "expired" }
  | { phase: "error"; message: string };

export interface DeviceCode {
  device_code: string;
  user_code: string;
  verification_uri: string;
  expires_in: number;
  interval: number;
}

export interface CloudClient {
  requestDeviceCode(input: { name: string; platform: string; machine_key?: string }): Promise<DeviceCode>;
  pollDeviceToken(deviceCode: string): Promise<
    | { kind: "ok"; deviceToken: string; deviceId: string }
    | { kind: "pending" }
    | { kind: "denied" }
    | { kind: "expired" }
  >;
}

const DEFAULT_INTERVAL_SECONDS = 3;

export interface LoginOptions {
  /** 每个阶段回调一次，供 CLI 打印进度 */
  onPhase?: (phase: LoginPhase) => void;
  /** 打开浏览器的副作用，测试里替换掉 */
  openBrowser?: (url: string) => void;
  /** 轮询间隔（秒）。服务端给了就用服务端的 */
  intervalSeconds?: number;
  /** 总超时，默认取服务端 expires_in */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * 跑完整个授权流程。
 *
 * 返回值而不是抛异常：拒绝、过期都是正常结果，调用方要能分别提示。
 * 只有网络层错误才抛。
 */
export async function runDeviceLogin(
  client: CloudClient,
  input: { name: string; platform: string; machine_key?: string },
  options: LoginOptions = {},
): Promise<LoginPhase> {
  const onPhase = options.onPhase ?? (() => {});
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  const code = await client.requestDeviceCode(input);
  const intervalMs =
    (options.intervalSeconds ?? code.interval ?? DEFAULT_INTERVAL_SECONDS) * 1000;
  const deadline = now() + code.expires_in * 1000;

  options.openBrowser?.(code.verification_uri);
  onPhase({
    phase: "waiting",
    userCode: code.user_code,
    verificationUri: code.verification_uri,
    remainingMs: code.expires_in * 1000,
  });

  // 轮询直到三种终局之一。不做无限重试：服务端 expires_in 到了就停。
  for (;;) {
    if (now() >= deadline) {
      const result: LoginPhase = { phase: "expired" };
      onPhase(result);
      return result;
    }
    await sleep(intervalMs);

    const polled = await client.pollDeviceToken(code.device_code);
    if (polled.kind === "ok") {
      // token 只能从这一次响应里拿：服务端把 device_code 标记为 consumed 后
      // 再轮询只会得到 410。所以必须在这里就带出去，不能事后再取。
      const result: LoginPhase = {
        phase: "success",
        deviceId: polled.deviceId,
        deviceToken: polled.deviceToken,
      };
      onPhase(result);
      return result;
    }
    if (polled.kind === "denied") {
      const result: LoginPhase = { phase: "denied" };
      onPhase(result);
      return result;
    }
    if (polled.kind === "expired") {
      const result: LoginPhase = { phase: "expired" };
      onPhase(result);
      return result;
    }
    onPhase({
      phase: "waiting",
      userCode: code.user_code,
      verificationUri: code.verification_uri,
      remainingMs: Math.max(0, deadline - now()),
    });
  }
}

/** 把服务端的状态码映射成结果。状态码含义见 devices.py。 */
export function mapTokenResponse(status: number, body: unknown): Awaited<
  ReturnType<CloudClient["pollDeviceToken"]>
> {
  if (status === 200) {
    const value = body as { device_token?: unknown; device_id?: unknown };
    if (typeof value?.device_token !== "string" || typeof value?.device_id !== "string") {
      throw new Error("服务端返回 200 但缺少 device_token / device_id");
    }
    return { kind: "ok", deviceToken: value.device_token, deviceId: value.device_id };
  }
  if (status === 428) return { kind: "pending" };
  if (status === 403) return { kind: "denied" };
  if (status === 410) return { kind: "expired" };
  throw new Error(`设备授权返回了未预期的状态码 ${status}`);
}

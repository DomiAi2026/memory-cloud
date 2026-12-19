import { beforeEach, describe, expect, it, vi } from "vitest";
import { createCoreOperations } from "./core-operations.js";

const mockClient = vi.hoisted(() => ({
  post: vi.fn(),
  put: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
}));
const createMock = vi.hoisted(() => vi.fn(() => mockClient));

vi.mock("axios", () => ({
  default: { create: createMock },
}));

describe("createCoreOperations", () => {
  beforeEach(() => {
    createMock.mockClear();
    mockClient.post.mockReset();
  });

  it("uses 30s default timeout and allows history-preview and readmit-quota POST endpoints", async () => {
    mockClient.post.mockResolvedValue({ status: 200, data: { ok: true } });
    const ops = createCoreOperations({
      host: "127.0.0.1",
      port: 8765,
      apiToken: ["fixture", "token"].join("-"),
    });

    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({
        baseURL: "http://127.0.0.1:8765",
        timeout: 30_000,
      }),
    );

    const previewRes = await ops.post("/api/v1/sources/history-preview", {
      source_ids: ["codex"],
    });
    expect(previewRes).toEqual({ state: "committed", data: { ok: true } });

    const readmitRes = await ops.post("/api/v1/cloud/readmit-quota", {
      source_ids: ["codex"],
    });
    expect(readmitRes).toEqual({ state: "committed", data: { ok: true } });

    await expect(
      ops.post("/api/v1/unexpected/endpoint", {}),
    ).rejects.toThrow("core_operation_path_not_allowed");
  });
});

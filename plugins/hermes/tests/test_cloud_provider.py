"""Managed automatic recall uses the current task and existing cloud login."""

import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest
from hermes_hy_memory import HyMemoryProvider


@pytest.fixture
def cloud(monkeypatch, tmp_path):
    for key in list(__import__("os").environ):
        if key.startswith("HY_MEMORY_"):
            monkeypatch.delenv(key)
    calls = []
    state = {"status": 200, "content": "prefer green"}

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            calls.append(
                (
                    self.path,
                    body,
                    self.headers.get("Authorization"),
                    self.headers.get("x-memory-host"),
                    self.headers.get("x-memory-trigger"),
                )
            )
            self.send_response(state["status"])
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(
                json.dumps(
                    {
                        "profile_summary": state.get("profile_summary"),
                        "results": state.get(
                            "results",
                            [{"id": "m1", "content": state["content"], "score": 0.85}],
                        ),
                    }
                ).encode()
            )

        def log_message(self, *_args):
            pass

    server = HTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    origin = f"http://127.0.0.1:{server.server_port}"
    credential = tmp_path / "cloud-credential.json"
    credential.write_text(
        json.dumps({"base_url": origin, "device_token": "private-device-token"})
    )
    credential.chmod(0o600)
    connection = tmp_path / "connection.json"
    connection.write_text(
        json.dumps(
            {
                "schema_version": 1,
                "transport": "memory-cloud",
                "base_url": origin,
                "data_dir": str(tmp_path),
            }
        )
    )
    connection.chmod(0o600)
    monkeypatch.setenv("HY_MEMORY_CONNECTION_FILE", str(connection))
    provider = HyMemoryProvider()
    assert provider.is_available()
    provider.initialize("cloud-session", hermes_home=str(tmp_path))
    yield provider, calls, state, credential, origin
    provider.shutdown()
    server.shutdown()
    server.server_close()
    thread.join(2)


def test_first_ordinary_prompt_reads_cloud_and_later_turn_reads_current_content(cloud):
    provider, calls, state, _credential, _origin = cloud
    assert "prefer green" in provider.prefetch("design page")
    provider.queue_prefetch("design page")
    provider._queue.join()
    assert len(calls) == 1
    state["content"] = "prefer blue now"
    assert "prefer blue now" in provider.prefetch("design page")
    assert [call[1]["query"] for call in calls] == ["design page", "design page"]
    assert all(
        call[0] == "/api/v1/recall"
        and call[2] == "Bearer private-device-token"
        and call[3] == "hermes"
        and call[4] == "auto"
        and call[1]["host"] == "hermes"
        and "min_score" not in call[1]
        for call in calls
    )
    assert not provider.auto_capture
    assert {tool["name"] for tool in provider.get_tool_schemas()} == {
        "hy_memory_search"
    }
    assert "private-device-token" not in str(provider.identity_signature())


def test_refused_cloud_login_never_retries_or_falls_back(cloud, monkeypatch):
    provider, calls, state, _credential, _origin = cloud
    state["status"] = 403
    monkeypatch.setattr(
        provider,
        "_broker_request",
        lambda *args: pytest.fail("cloud denial must not fall back"),
    )
    assert provider.prefetch("design page") == ""
    assert len(calls) == 1
    assert provider.last_error == "http_failure"
    assert "private-device-token" not in provider.last_error


def test_hermes_cloud_filters_followups_scores_clamps_and_ignores_profile(cloud):
    provider, calls, state, _credential, _origin = cloud
    # Generic follow-ups, same-session resume nudges, and trivial acknowledgements skip network recall
    for skipped in ("好的", "接下来如何验证", "what's next?", "任务中断了，继续", "任务中断了继续"):
        assert provider.prefetch(skipped) == ""
    assert calls == []

    # Queries over 2000 chars are clamped cleanly before hitting /api/v1/recall; legacy profile_summary is ignored
    state["profile_summary"] = "独立开发者"
    state["results"] = [
        {"id": "low-1", "content": "low relevance noise", "score": 0.24},
        {"id": "high-1", "content": "prefer strict verification", "score": 0.78},
    ]
    injected = provider.prefetch("x" * 2500)
    assert "prefer strict verification" in injected
    assert "low relevance noise" not in injected
    assert "用户画像" not in injected
    assert "独立开发者" not in injected
    assert len(calls[-1][1]["query"]) == 2000

    # Turn 2 with new hit injects hit without profile
    state["results"] = [{"id": "high-2", "content": "second turn hit", "score": 0.9}]
    second = provider.prefetch("check deploy workflow")
    assert "second turn hit" in second
    assert "用户画像：独立开发者" not in second

    # Low-score only (zero valid hits) is never injected
    state["results"] = [{"id": "low-2", "content": "too low", "score": 0.2}]
    assert provider.prefetch("third prompt check") == ""


@pytest.mark.parametrize("change", ["origin", "permissions"])
def test_cloud_credential_must_be_private_and_bound_to_the_target_origin(cloud, change):
    provider, calls, _state, credential, _origin = cloud
    if change == "origin":
        credential.write_text(
            json.dumps(
                {
                    "base_url": "https://another.example",
                    "device_token": "private-device-token",
                }
            )
        )
    else:
        credential.chmod(0o644)
    assert provider.prefetch("design page") == ""
    assert calls == []
    assert "private-device-token" not in provider.last_error


def test_hermes_cloud_current_project_and_exclusions(cloud, tmp_path, monkeypatch):
    provider, calls, state, _credential, _origin = cloud
    open_proj = "/srv/projects/alpha-app"
    secret_proj = tmp_path / "projects" / "top-secret"
    secret_proj.mkdir(parents=True)
    generic_proj = "/srv/projects/src"

    (tmp_path / "sync-excludes.json").write_text(
        json.dumps({"version": 1, "directories": [str(secret_proj)]}),
        encoding="utf-8",
    )

    # Non-excluded named directory forwards sanitized current_project
    assert "prefer green" in provider.prefetch("check rules", cwd=open_proj)
    assert calls[-1][1]["current_project"] == "alpha-app"

    # Generic basename omits current_project (distinct content so session dedup passes)
    calls.clear()
    state["content"] = "prefer teal"
    assert "prefer teal" in provider.prefetch("check rules", cwd=generic_proj)
    assert "current_project" not in calls[-1][1]

    # Excluded directory via sync-excludes.json skips prefetch & queue_prefetch silently (0 calls)
    calls.clear()
    state["content"] = "prefer secret"
    assert provider.prefetch("check rules", cwd=str(secret_proj / "nested")) == ""
    provider.queue_prefetch("check rules", cwd=str(secret_proj / "nested"))
    provider._queue.join()
    assert calls == []

    # .memcloudignore also excludes silently without reading its content
    ignored_proj = tmp_path / "projects" / "ignored-app"
    (ignored_proj / "sub").mkdir(parents=True)
    (ignored_proj / ".memcloudignore").write_text("", encoding="utf-8")
    assert provider.prefetch("check rules", cwd=str(ignored_proj / "sub")) == ""
    assert calls == []

    # sync_turn in excluded dir does not enqueue or hit _add
    add_calls = []
    monkeypatch.setattr(provider, "auto_capture", True)
    monkeypatch.setattr(provider, "_add", lambda text, sess: add_calls.append((text, sess)))
    provider.sync_turn("secret message", "ok", cwd=str(secret_proj))
    provider._queue.join()
    assert add_calls == []
    assert provider.last_error is None

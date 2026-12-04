"""Read the existing Spark stability report for the Modern settings pane."""

from datetime import datetime, timedelta, timezone
import json

from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse


PROBES = ("tailscale_chat_page", "qwen_35b", "transcription", "qwen_voice")


def recovery_summary(path, *, now=None):
    try:
        if path.stat().st_size > 2_000_000:
            raise ValueError("unexpected_report_size")
        report = json.loads(path.read_text(encoding="utf-8"))
        stamp = datetime.fromisoformat(report["as_of_utc"])
        campaign_end = datetime.fromisoformat(report["end_utc"])
        now = now or datetime.now(timezone.utc)
        if stamp > now + timedelta(minutes=5):
            raise ValueError("unexpected_report_time")
        probes = {}
        for key in PROBES:
            if row := report["health_probes"].get(key):
                total, ok = row["observed_samples"], row["successful_samples"]
                if not all(type(value) is int for value in (total, ok)) or not 0 <= ok <= total:
                    raise ValueError("unexpected_probe_count")
                probes[key] = {"checked": total, "successful": ok}
        schedule = []
        for row in report["restore_schedule"]:
            due = datetime.fromisoformat(row["due_utc"])
            if row["status"] in {"passed", "failed"}:
                status = row["status"]
            else:
                status = "awaiting_result" if stamp >= due else "pending"
            schedule.append({"due_at": due.isoformat(), "status": status})
        return {
            "observed_at": stamp.isoformat(),
            "stale": stamp < min(now, campaign_end) - timedelta(minutes=90),
            "planned": report["expected_scheduled_samples"],
            "missing": len(report["missing_slots_utc"]),
            "errors": len(report["sample_errors"]),
            "unhealthy": len(report["unhealthy_samples"]),
            "probes": probes,
            "restore_schedule": schedule,
        }
    except (OSError, ValueError, KeyError, AttributeError, TypeError):
        raise HTTPException(503, "暂时无法读取 Spark 的观测与恢复记录。") from None


def mount_recovery(app, report_path):
    @app.get("/api/workspace/recovery")
    def recovery(request: Request):
        app.state.web_window.require(request.headers.get("X-Saya-Web-Window", ""))
        return JSONResponse(recovery_summary(report_path), headers={"Cache-Control": "no-store"})

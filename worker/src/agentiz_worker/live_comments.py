"""Soft amendments: remarks written into the task thread while the run works reach the agent.

The server freezes the thread when a run is queued. With ``liveComments`` on in the job, this
module asks the server for remarks written after that (``POST /jobs/{id}/comments``) at every stage
start and after every agent turn, hands them to the agent in the same conversation — so it keeps
its context and the work already done — and acknowledges them (``/comments/ack``), which the server
records on the comment and says out loud in the thread.

Failure here never fails the run: an unreachable endpoint means "no remarks this time", and an
undelivered remark is raised again by the server once the flow lets the task go.
"""

from __future__ import annotations

import sys
from typing import Any, Callable

#: How many times one stage may be sent back to work on fresh remarks. A person writing ten
#: comments in a row gets them batched; this only stops a pathological ping-pong.
MAX_AMENDMENT_ROUNDS = 5

AMENDMENT_HEADER = (
    "Пока ты работал, к задаче пришли новые комментарии. Это правки к текущей работе, а не новая задача."
)
AMENDMENT_RULES = (
    "Как с ними работать:\n"
    "- Не начинай заново и не переделывай то, что правка не затрагивает. Учти правку в уже сделанном.\n"
    "- Сначала коротко оцени, что она затрагивает, потом поправь только это.\n"
    "- Если правка противоречит задаче или требует переделать большую часть работы — не ломай сделанное "
    "молча: напиши, что затронуто и сколько переделки, и сделай то, что можно сделать безопасно.\n"
    "- Если комментарий — вопрос или просто «ок», ответь на него и продолжай.\n"
    "- В итоговом ответе отдельной строкой напиши «По правкам: …» — что именно ты сделал по каждой."
)
CARRIED_HEADER = (
    "Во время этого запуска к задаче пришли правки; предыдущий этап их уже получил. Учитывай их тоже"
    " (и проверь, что они выполнены):"
)


def _format(comments: list[dict[str, Any]]) -> str:
    lines = []
    for index, comment in enumerate(comments, 1):
        who = comment.get("authorName") or ("человек" if comment.get("authorKind") == "human" else "агент")
        kind = "совет/человек" if comment.get("authorKind") == "human" else "агент"
        when = str(comment.get("createdAt") or "")[:16].replace("T", " ")
        lines.append(f"{index}. [{kind}: {who}, {when} UTC]\n{str(comment.get('body') or '').strip()}")
    return "\n\n".join(lines)


def amendment_message(comments: list[dict[str, Any]]) -> str:
    return f"{AMENDMENT_HEADER}\n\n{_format(comments)}\n\n{AMENDMENT_RULES}"


class LiveComments:
    """Per job: fetches pending remarks, acknowledges them, remembers them for later stages."""

    def __init__(self, client: Any, job: dict[str, Any], emit: Callable[..., None] | None = None):
        self.client = client
        self.job = job
        self.enabled = bool(job.get("liveComments"))
        self.emit = emit
        #: Everything delivered during this job, oldest first — later stages are told about it.
        self.delivered: list[dict[str, Any]] = []

    def _fetch(self) -> list[dict[str, Any]]:
        if not self.enabled:
            return []
        try:
            data = self.client.post(f"/jobs/{self.job['jobId']}/comments", self.job, {}, timeout=15) or {}
        except Exception as error:  # a remark is never worth failing the run for
            print(f"live comments: fetch failed: {error}", file=sys.stderr, flush=True)
            return []
        comments = data.get("comments") if isinstance(data, dict) else None
        return [item for item in comments or [] if isinstance(item, dict) and item.get("id")]

    def _ack(self, comments: list[dict[str, Any]], stage_id: Any, role: str | None) -> list[dict[str, Any]]:
        try:
            data = self.client.post(f"/jobs/{self.job['jobId']}/comments/ack", self.job, {
                "ids": [item["id"] for item in comments],
                "stageExecutionId": str(stage_id) if stage_id else None,
                "role": role,
            }, timeout=15) or {}
        except Exception as error:
            # Not acknowledged = not delivered: do not hand the agent something the server will
            # raise again as a separate round later.
            print(f"live comments: ack failed: {error}", file=sys.stderr, flush=True)
            return []
        accepted = set(data.get("delivered") or []) if isinstance(data, dict) else set()
        taken = [item for item in comments if item["id"] in accepted]
        self.delivered.extend(taken)
        if taken and self.emit:
            self.emit("stage.live_comments", stage_id, f"Агенту переданы правки из комментариев: {len(taken)}")
        return taken

    def take(self, stage_id: Any, role: str | None) -> list[dict[str, Any]]:
        """New remarks for this stage, acknowledged. Empty when off or nothing new."""
        fresh = self._fetch()
        return self._ack(fresh, stage_id, role) if fresh else []

    def stage_preamble(self, stage_id: Any, role: str | None) -> str:
        """Text appended to a stage's first message: remarks earlier stages got, plus new ones."""
        if not self.enabled:
            return ""
        carried = list(self.delivered)
        fresh = self.take(stage_id, role)
        parts = []
        if carried:
            parts.append(f"{CARRIED_HEADER}\n\n{_format(carried)}")
        if fresh:
            parts.append(amendment_message(fresh))
        return "\n\n".join(parts)

    def poller(self, stage_id: Any, role: str | None) -> Callable[[], str | None] | None:
        """For run_openhands: after each agent turn, the next amendment message or None."""
        if not self.enabled:
            return None

        def poll() -> str | None:
            fresh = self.take(stage_id, role)
            return amendment_message(fresh) if fresh else None

        return poll

"""Map identity-provider groups to QuickIMS roles."""

from __future__ import annotations

from ..services.sysconfig import SystemConfig, split_list

ROLE_RANK = {"viewer": 1, "editor": 2, "admin": 3}


def has_role(user_role: str, needed: str) -> bool:
    return ROLE_RANK.get(user_role, 0) >= ROLE_RANK.get(needed, 99)


def normalize_groups(raw) -> list[str]:
    if raw is None:
        return []
    if isinstance(raw, str):
        return [g.strip() for g in raw.split(",") if g.strip()]
    if isinstance(raw, (list, tuple)):
        out: list[str] = []
        for g in raw:
            if isinstance(g, dict):  # some IdPs send objects
                g = g.get("id") or g.get("name") or g.get("displayname")
            if g is not None and str(g).strip():
                out.append(str(g).strip())
        return out
    return [str(raw)]


def role_from_groups(cfg: SystemConfig, groups: list[str]) -> str | None:
    """Return the role for these groups, or None if access must be denied."""
    gset = {g.lower() for g in groups}
    allowed = [g.lower() for g in split_list(cfg["allowed_groups"])]
    if allowed and not gset.intersection(allowed):
        return None
    for role, key in (("admin", "role_admin_groups"), ("editor", "role_editor_groups"), ("viewer", "role_viewer_groups")):
        wanted = [g.lower() for g in split_list(cfg[key])]
        if wanted and gset.intersection(wanted):
            return role
    default = cfg["default_role"]
    return None if default == "none" else default

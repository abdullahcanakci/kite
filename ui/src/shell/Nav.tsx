import type { ReactNode } from "react";
import { NavLink } from "react-router";
import { useCounts } from "../api/hooks";
import { AgentsIcon, DraftsIcon, InboxIcon, LogoMark, ProjectsIcon, SentIcon, TemplatesIcon } from "../components/Icons";
import { useOwner } from "./AuthGate";

interface Entry {
  to: string;
  label: string;
  /** The tab bar's shorter label, where it differs. */
  short?: string;
  icon: ReactNode;
  count?: number;
  countText?: string;
}

/**
 * The main navigation: an icon-only rail on the left on desktop, a bottom tab bar under 640px
 * (CSS only). Mail first, then the settings-like screens. Only Agent drafts has a count: unread
 * mail is not modelled by the backend yet.
 */
export function Nav() {
  const owner = useOwner();
  const counts = useCounts();
  const draftCount = counts.data?.drafts_pending ?? 0;
  const draftText = draftCount > 99 ? "99+" : String(draftCount);

  const mail: Entry[] = [
    { to: "/inbox", label: "Inbox", icon: <InboxIcon /> },
    { to: "/sent", label: "Sent", icon: <SentIcon /> },
    { to: "/drafts", label: "Agent drafts", short: "Drafts", icon: <DraftsIcon />, count: draftCount, countText: draftText },
  ];
  const manage: Entry[] = [
    { to: "/templates", label: "Templates", icon: <TemplatesIcon /> },
    { to: "/agents", label: "Agents", icon: <AgentsIcon /> },
    { to: "/projects", label: "Projects", icon: <ProjectsIcon /> },
  ];

  return (
    <nav aria-label="Main" className="nav">
      <span className="nav-logo">
        <LogoMark />
      </span>
      {mail.map((entry) => (
        <NavItem key={entry.to} entry={entry} />
      ))}
      <hr className="nav-sep" />
      {manage.map((entry) => (
        <NavItem key={entry.to} entry={entry} />
      ))}
      {owner.email && (
        <span className="nav-avatar" role="img" aria-label={`Signed in as ${owner.email}`} title={`Signed in as ${owner.email}`}>
          {owner.email.charAt(0).toUpperCase()}
        </span>
      )}
    </nav>
  );
}

function NavItem({ entry }: { entry: Entry }) {
  const hasCount = !!entry.count;
  const name = hasCount ? `${entry.label}, ${entry.countText} waiting` : entry.label;
  return (
    <NavLink to={entry.to} className="nav-item" aria-label={name} title={entry.label}>
      {entry.icon}
      <span className="nav-text" aria-hidden="true">
        {entry.short ?? entry.label}
      </span>
      {hasCount && (
        <span className="nav-badge mono" aria-hidden="true">
          {entry.countText}
        </span>
      )}
    </NavLink>
  );
}

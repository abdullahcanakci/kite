import { EmptyState } from "../components/EmptyState";
import { PageHeader } from "../shell/PageHeader";

export function NotFound() {
  return (
    <div className="page">
      <PageHeader title="Not found" back={{ to: "/inbox", label: "Back to Inbox" }} level="page" />
      <EmptyState title="Nothing here">
        <p>This address does not match a screen in Kite.</p>
      </EmptyState>
    </div>
  );
}

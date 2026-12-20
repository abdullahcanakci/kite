import { useMemo, useState } from "react";
import { useTemplates } from "../../api/hooks";
import type { Template } from "../../api/types";
import { Banner } from "../../components/Banner";
import { Button } from "../../components/Button";
import { SearchIcon } from "../../components/Icons";
import { Modal } from "../../components/Modal";
import { SkeletonRows } from "../../components/Spinner";
import { errorText } from "../../lib/errors";

interface TemplatePickerProps {
  projectId: string;
  projectName: string;
  /** The template in use, chosen first. */
  current: Template | null;
  onPick: (template: Template) => void;
  onClose: () => void;
}

/** "Select template": the project's templates, searchable. Choosing one replaces the subject and message. */
export function TemplatePicker({ projectId, projectName, current, onPick, onClose }: TemplatePickerProps) {
  const templates = useTemplates();
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState<string | null>(current?.id ?? null);

  const own = useMemo(() => (templates.data ?? []).filter((template) => template.project_id === projectId), [templates.data, projectId]);
  const needle = query.trim().toLowerCase();
  const shown = own.filter((template) => !needle || template.name.includes(needle) || template.subject.toLowerCase().includes(needle));
  const picked = own.find((template) => template.id === chosen);

  return (
    <Modal
      title="Select template"
      onClose={onClose}
      width="narrow"
      footer={
        <>
          <span className="muted small modal-foot-start">Replaces the subject and message</span>
          <Button variant="filled" disabled={!picked} onClick={() => picked && onPick(picked)}>
            Use template
          </Button>
        </>
      }
    >
      <label className="search">
        <SearchIcon />
        <input
          type="search"
          aria-label="Search templates"
          placeholder={`Search ${projectName} templates`}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>
      {templates.isPending && <SkeletonRows rows={2} label="Loading templates" />}
      {templates.isError && (
        <Banner actions={<Button onClick={() => void templates.refetch()}>Try again</Button>}>{errorText(templates.error)}</Banner>
      )}
      {templates.isSuccess && own.length === 0 && <p className="muted small">{projectName} has no templates yet. Add one under Templates.</p>}
      {templates.isSuccess && own.length > 0 && shown.length === 0 && <p className="muted small">No templates match.</p>}
      {shown.length > 0 && (
        <ul className="list picker-list" role="list" aria-label="Templates">
          {shown.map((template) => (
            <li key={template.id}>
              <button
                type="button"
                className="item picker-item"
                aria-pressed={template.id === chosen}
                onClick={() => setChosen(template.id)}
                onDoubleClick={() => onPick(template)}
              >
                <span className="item-text">
                  <span className="item-title mono">{template.name}</span>
                  <span className="muted small item-sub">{template.subject}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}

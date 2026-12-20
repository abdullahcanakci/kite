import { type FormEvent, useId, useState } from "react";
import { useNavigate } from "react-router";
import type { Project, Template } from "../../api/types";
import { Button } from "../../components/Button";
import { SelectField, TextField } from "../../components/Field";
import { Modal } from "../../components/Modal";

/** Same rule as the backend's template names (src/services/templates.ts), checked early for a clearer message. */
const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const NAME_MAX = 64;

export function nameProblem(name: string, projectId: string, templates: Template[], exceptId?: string): string | null {
  if (!name) return null;
  if (name.length > NAME_MAX) return `At most ${NAME_MAX} characters.`;
  if (!NAME.test(name)) return "Use lower-case letters, digits and single hyphens, like invoice-reminder.";
  if (templates.some((template) => template.project_id === projectId && template.name === name && template.id !== exceptId)) {
    return "This project already has a template with this name.";
  }
  return null;
}

/**
 * Name and project. Nothing is saved here: the API needs a subject and a body to create a template,
 * so this opens an unsaved editor and Save creates it.
 */
export function NewTemplateModal({
  projects,
  templates,
  defaultProject,
  onClose,
}: {
  projects: Project[];
  templates: Template[];
  defaultProject: string | null;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [projectId, setProjectId] = useState(defaultProject ?? projects[0]?.id ?? "");
  const navigate = useNavigate();
  const formId = useId();
  const problem = nameProblem(name.trim(), projectId, templates);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (problem || !name.trim() || !projectId) return;
    onClose();
    navigate(`/templates/new?${new URLSearchParams({ project: projectId, name: name.trim() })}`);
  }

  return (
    <Modal
      title="New template"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="filled" type="submit" form={formId} disabled={!!problem || !name.trim() || !projectId}>
            Create template
          </Button>
        </>
      }
    >
      <form id={formId} className="stack" onSubmit={submit}>
        <TextField
          label="Name"
          mono
          value={name}
          onChange={(event) => setName(event.target.value)}
          error={problem}
          hint="Agents and the API use this name."
          placeholder="invoice-reminder"
          autoComplete="off"
          spellCheck={false}
        />
        <SelectField label="Project" value={projectId} onChange={(event) => setProjectId(event.target.value)}>
          {projects.map((project) => (
            <option key={project.id} value={project.id}>
              {project.name}
            </option>
          ))}
        </SelectField>
      </form>
    </Modal>
  );
}

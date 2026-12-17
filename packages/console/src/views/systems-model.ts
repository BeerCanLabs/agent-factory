// E4-S5: the Systems screen's add-from-template flow, as pure functions so it is testable without a browser.
import type { SystemTemplateView, SystemFromTemplateRequest } from '../api/types.js';

export const SYSTEMS_EMPTY_TEXT = 'No systems yet. Add one from a template to give agents a place to work.';
export const SYSTEMS_EMPTY_NON_ADMIN_TEXT = 'No systems yet. An administrator can add one from a template.';
export const ADD_FROM_TEMPLATE_LABEL = 'Add from template';
export const CREDENTIAL_NOT_SHOWN_TEXT = 'Write-only. Stored once and never shown again.';

/** A template that names one credential per agent cannot take a single value (the control plane answers 409), so it is not offered. */
export function offeredTemplates(templates: readonly SystemTemplateView[]): SystemTemplateView[] {
  return templates.filter((t) => t.credentials.length === 1 && !t.credentials[0].name.includes('{'));
}

export interface AddFromTemplateForm {
  template: string;
  value: string;
}

/** The form for a freshly opened dialog, and the form after a save: the credential is always empty. */
export function emptyAddForm(template = ''): AddFromTemplateForm {
  return { template, value: '' };
}

export function canSaveAdd(form: AddFromTemplateForm, busy: boolean): boolean {
  return !busy && form.template !== '' && form.value.trim() !== '';
}

export function toAddRequest(form: AddFromTemplateForm): SystemFromTemplateRequest {
  return { template: form.template, value: form.value.trim() };
}

/** After a successful save: the credential is dropped and the template choice kept. Never keeps the value. */
export function afterSave(form: AddFromTemplateForm): AddFromTemplateForm {
  return emptyAddForm(form.template);
}

/** Failure text that never echoes the credential, even if a server message happened to contain it. */
export function addErrorText(message: string, value: string): string {
  const text = message || 'Failed to add system';
  return value && text.includes(value) ? text.split(value).join('[hidden]') : text;
}

/** Empty-state wording: only admins get the Add button, so only they are told to add one. */
export function emptyText(isAdmin: boolean): string {
  return isAdmin ? SYSTEMS_EMPTY_TEXT : SYSTEMS_EMPTY_NON_ADMIN_TEXT;
}

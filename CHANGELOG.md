# Changelog

## 0.2.0 (2026-12-30)

### Added

- **Subaddressing.** Mail to `user+tag@domain` is filed under `user@`: the exact address wins,
  then the base address, then the catch-all. The full address stays on the message. Without a
  catch-all, turn on subaddressing for the zone in the Cloudflare dashboard (Email Routing >
  Settings). Sending from a plus address is still not allowed.
- **Find mail by recipient.** `list_messages` and `GET /api/messages` take an exact `to` filter,
  and the text query also matches the address a message was delivered to.
- **Deleting mail.** Messages can be deleted for good from the panel, the API
  (`DELETE /api/messages/:id`, `POST /api/messages/delete`) and MCP (`delete_message`, up to 100
  ids). A message that is being sent cannot be deleted. There is no trash: a message Cloudflare
  delivers again after it was deleted is stored again.
- **`email_delete` permission.** Agents delete only with this per-project permission, off by
  default ("Delete mail" on the Agents screen and the approval page).
- **Muting a project.** "Mute notifications" on a project stops push notifications for its mail,
  agent drafts and bounces on every device. Mail is stored and listed as before.

### Changed

- A reply draft whose original message was deleted can still be edited, approved and sent; it goes
  out without `In-Reply-To`.

### Upgrading

- Two migrations: `0008_email_delete` and `0009_project_mute`. `npm run deploy` applies them after
  the deploy.

### Known limits

- The panel deletes one message at a time; bulk delete is in the API and MCP only.
- A late delivery event for a deleted message can attach to another message with the same sender,
  recipient and subject sent in the 24 hours before it.

## 0.1.0 (2026-12-20)

First version: receiving and sending for several projects, templates, agent drafts with approval,
MCP with Kite-issued keys and OAuth for Claude apps, the panel, push notifications.

-- Ask Jas inside the CRM (2026-12-07): files and pictures Jas sends in a CRM chat (charts, exports).
-- Messages themselves live in bot_messages under a per-profile chat id; only the bot reads or writes these.
create table if not exists botw.chat_files (
  id bigserial primary key,
  chat_id bigint not null,
  message_id bigint,
  name text not null,
  mime text not null,
  data bytea not null,
  created_at timestamptz not null default now()
);
create index if not exists chat_files_chat_idx on botw.chat_files (chat_id, message_id);
grant select, insert, delete on botw.chat_files to crm_bot;
grant usage, select on sequence botw.chat_files_id_seq to crm_bot;

-- Move legacy staff sign-in emails to the Sanam brand domain (@staff.sanam).
-- Only the email address changes: auth user id, password hash, roles and all linked data stay the same,
-- so staff keep signing in with the same username and password.
-- Idempotent: re-running affects no rows once migrated.

begin;

update auth.identities i
set identity_data = jsonb_set(
      i.identity_data,
      '{email}',
      to_jsonb(replace(i.identity_data->>'email', '@staff.tomo', '@staff.sanam'))
    ),
    updated_at = now()
where i.provider = 'email'
  and i.identity_data->>'email' like '%@staff.tomo';

update auth.users u
set email = replace(u.email, '@staff.tomo', '@staff.sanam'),
    updated_at = now()
where u.email like '%@staff.tomo';

commit;

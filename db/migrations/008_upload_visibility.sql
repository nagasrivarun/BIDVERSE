-- BIDVERSE migration 008: explicit upload visibility
--
-- Every stored file now records who may fetch it (see server/uploads.js):
--   public  -> avatars and community post images; any visitor may read them.
--   private -> everything else; only the signed-in owner may read it.
--
-- Rows created before this migration are backfilled from the content that
-- references them, so existing avatars and post images keep working. Anything
-- unreferenced stays private instead of becoming anonymously readable.

alter table uploads add column if not exists visibility text not null default 'private';
alter table uploads drop constraint if exists uploads_visibility_check;
alter table uploads add constraint uploads_visibility_check check (visibility in ('public','private'));

update uploads u
   set visibility = 'public'
 where u.visibility = 'private'
   and (
     exists (select 1 from users x where x.avatar_path = '/uploads/' || u.name)
     or exists (select 1 from community_posts p where p.image_path = '/uploads/' || u.name)
   );

create index if not exists uploads_visibility_idx on uploads (visibility);

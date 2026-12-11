-- Made-up records covering the awkward cases. No real people.
insert into auth.users (id, email, raw_user_meta_data) values
  ('11111111-1111-4111-8111-111111111111', 'admin@example.test', '{"full_name":"Ada Admin"}'),
  ('22222222-2222-4222-8222-222222222222', 'jose@example.test',  '{"full_name":"José Núñez 🙂","mobile":"+34 600","country":"Spain","country_code":"ES"}'),
  ('33333333-3333-4333-8333-333333333333', 'priya@example.test', '{"full_name":"प्रिया शर्मा","country":"India","country_code":"IN"}'),
  ('44444444-4444-4444-8444-444444444444', 'noprofile@example.test', '{}');
-- login details as Supabase keeps them (password 'Fixture-pass-1' as a bcrypt hash; the 4th never confirmed its email)
update auth.users set aud = 'authenticated', role = 'authenticated', encrypted_password = '$2a$10$00.3KW99VrumO.wiYL3G3eKygUjJ.w5XtGHHjg7KPgecQQq/lTYqm',
  email_confirmed_at = '2025-01-02 03:04:06.654321+00', last_sign_in_at = '2025-03-04 05:06:07.1+00', updated_at = '2025-03-04 05:06:07.1+00',
  raw_app_meta_data = '{"provider":"email","providers":["email"]}', confirmation_token = 'internal-not-copied'
  where id <> '44444444-4444-4444-8444-444444444444';
update auth.users set encrypted_password = '$2a$10$00.3KW99VrumO.wiYL3G3eKygUjJ.w5XtGHHjg7KPgecQQq/lTYqm', raw_app_meta_data = '{"provider":"email","providers":["email"]}'
  where id = '44444444-4444-4444-8444-444444444444';
-- the sign-up trigger created the profiles; make the 4th an auth account without a profile
delete from public.profiles where id = '44444444-4444-4444-8444-444444444444';
update public.profiles set role = 'admin', created_at = '2025-01-02 03:04:05.123456+00' where id = '11111111-1111-4111-8111-111111111111';
update public.profiles set baazex_id = 'BX-100', bonus_questions = 15, questions_used = 3, avatar = 'https://example.test/a.png',
  email_preferences = '{"productUpdates":false,"courseNotifications":true,"weeklyDigest":true}' where id = '22222222-2222-4222-8222-222222222222';
update public.profiles set baazex_id = 'BX-100', plan = 'basic' where id = '33333333-3333-4333-8333-333333333333';

insert into public.categories values
  ('cat-a', 'basics', 'Basics', 'Start here', 'book', 'Beginner', 4),
  ('cat-b', 'advanced', 'Advanced', '', '', 'Advanced', 0);

insert into public.courses (id, slug, title, subtitle, description, category_id, difficulty, duration_hours, objectives, instructor, status, popular, featured, quiz_id, modules, created_at, updated_at) values
  ('course-1', 'forex-101', 'Forex 101', 'Sub', 'Desc with "quotes" and ünïcödé', 'cat-a', 'Beginner', 1.50, '["Read a quote","Spot a trend"]', 'Academy', 'published', true, false, 'quiz-1',
   '[{"id":"m1","title":"Module","order":1,"lessons":[{"id":"l1","slug":"a","title":"Lesson A","durationMinutes":10,"order":1,"summary":"","content":["x"],"resourceName":"r"},{"id":"l2","slug":"b","title":"Lesson B","durationMinutes":12,"order":2,"summary":"","content":[],"resourceName":""}]}]',
   '2025-02-01 10:00:00.5+00', '2025-02-03 11:22:33.987654+00'),
  ('course-2', 'risk', 'Risk (draft)', '', '', 'cat-b', 'Advanced', 0.1, '[]', '', 'draft', false, true, '', '[]', now(), now());

insert into public.quizzes values
  ('quiz-1', 'course-1', 'Forex quiz', 70, '[{"id":"q1","prompt":"?","options":[{"id":"a","text":"A"}],"correctOptionId":"a","explanation":""}]');

insert into public.enrollments values
  ('22222222-2222-4222-8222-222222222222', 'course-1', '2025-03-01 00:00:00+00', false),
  ('22222222-2222-4222-8222-222222222222', 'course-2', '2025-03-02 00:00:00+00', true),
  ('33333333-3333-4333-8333-333333333333', 'course-1', now(), false);

insert into public.lesson_progress values
  ('22222222-2222-4222-8222-222222222222', 'course-1', 'l1', true, '2025-03-05 08:00:00.001+00'),
  ('22222222-2222-4222-8222-222222222222', 'course-1', 'l2', true, null),
  ('33333333-3333-4333-8333-333333333333', 'course-deleted', 'lx', true, now());

insert into public.lesson_notes values
  ('22222222-2222-4222-8222-222222222222', 'l1', 'Note ✓ with emoji 🚀 and नमस्ते', now()),
  ('33333333-3333-4333-8333-333333333333', 'l1', '', now());

insert into public.quiz_attempts values
  ('attempt_a', '22222222-2222-4222-8222-222222222222', 'quiz-1', 'course-1', '{"q1":"a"}', 100, true, '2025-03-06 09:00:00+00'),
  ('attempt_b', '33333333-3333-4333-8333-333333333333', 'quiz-1', 'course-1', '{}', 0, false, now());

insert into public.certificates values
  ('BAZ-ACAD-2025-AB12C', '22222222-2222-4222-8222-222222222222', 'course-1', 'José Núñez 🙂', 'Forex 101', '2025-03-06 09:00:01+00');

insert into public.activity
  select 'act_' || g, '22222222-2222-4222-8222-222222222222', 'Lesson completed', 'Lesson ' || g, 'lesson', now() - (g || ' minutes')::interval
  from generate_series(1, 7) g;

insert into public.deposits (id, user_id, baazex_id, amount_usd, questions_added, reference, created_at) values
  ('aaaaaaaa-0000-4000-8000-000000000001', '22222222-2222-4222-8222-222222222222', 'BX-100', 100.10, 15, 'REF-1', '2025-04-01 00:00:00+00'),
  ('aaaaaaaa-0000-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222', 'BX-100', 0.15, 1, 'REF-2', now()),
  ('aaaaaaaa-0000-4000-8000-000000000003', '22222222-2222-4222-8222-222222222222', 'BX-100', 12345678.99, 1851852, 'REF-3', now());

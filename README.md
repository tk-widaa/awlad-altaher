# AWLAD ALTAHER — أولاد الطاهر

**منصة شركة هندسة برمجيات مستقلة بالذكاء الاصطناعي (وكيلان متكاملان: وداعه وجورجينا)**  
بإشراف المالك البشري **وداعه — السفير (The Ambassador)**.

## الفلسفة الهندسية
تم دمج كافة التخصصات البرمجية الستة في **وكيلين فقط** مستقلين بذاكرة وهوية وصلاحيات منفصلة:

1. **WIDAA (`وداعه`)**: المدير العام (CEO) + المهندس المعماري ومخطط المشاريع + مهندس الأمن السيبراني + مهندس قواعد البيانات (SQL / PostgreSQL / Supabase / RLS).
2. **GEORGINA (`جورجينا`)**: مصممة واجهات وتجربة مستخدم أولى (UI/UX) + مهندسة ويب متكاملة (Full-Stack: HTML, CSS, JS, TS, React, Next.js, Node, Python, PHP).

النظام لا يستخدم أي محاكاة أو ردود جاهزة؛ بل يتصل بنماذج ذكاء اصطناعي حقيقية قابلة للتخصيص لكل وكيل (Anthropic / OpenAI / Gemini / OpenRouter / Ollama أو أي مزود متوافق مع OpenAI) لبناء مواقع كاملة متعددة الملفات مباشرة من النصوص.

## المتطلبات
- **Node.js >= 20** (تم الاختبار على `v24.15.0`)
- مفتاح API حقيقي لواحد على الأقل من المزودين المدعومين (أو خادم Ollama محلي).

## التشغيل السريع
```bash
cp .env.example .env
# أضف مفتاح API في ملف .env (أو من شاشة الإعدادات داخل المنصة)
npm start
```
افتح المتصفح على: `http://127.0.0.1:3000`

## الاختبارات
```bash
npm test
```
تعمل الاختبارات في مجلد مؤقت معزول بالكامل (`os.tmpdir()`) ولا تلمس `data/` أو `projects/`.

## النشر السحابي
- **Railway / Render / Docker (مُوصى به للتخزين الدائم):** يحتوي المشروع على `Dockerfile` و `railway.json` جاهزين للاستيراد المباشر من GitHub.
- **Vercel Serverless:** يحتوي المشروع على `vercel.json` و `api/index.js`؛ عند التشغيل على Vercel يستخدم التخزين المؤقت `/tmp` تلقائياً. للتخزين الدائم، استخدم مخطط Supabase الجاهز في `supabase/migrations/001_initial_schema.sql`.

## الوثائق
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — المعمارية الكاملة وهيكل المجلدات وخارطة الطريق.
- [docs/AGENTS_AND_ORCHESTRATION.md](docs/AGENTS_AND_ORCHESTRATION.md) — تصميم الوكيلين وتنسيق بناء المواقع.
- [docs/PERMISSIONS_AND_SECURITY.md](docs/PERMISSIONS_AND_SECURITY.md) — محرك الصلاحيات والموافقات والأمن.
- [supabase/migrations/001_initial_schema.sql](supabase/migrations/001_initial_schema.sql) — مخطط قاعدة البيانات الكامل مع `pgvector` و RLS.

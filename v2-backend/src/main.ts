import * as dotenv from 'dotenv';
import * as path from 'path';

// Load .env from v2-backend root, fallback to parent root if needed
dotenv.config({ path: path.resolve(__dirname, '../.env') });
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

// Configure gRPC KeepAlive to prevent idle deadline timeouts (4 DEADLINE_EXCEEDED)
process.env.GRPC_KEEPALIVE_TIME_MS = process.env.GRPC_KEEPALIVE_TIME_MS || '15000';
process.env.GRPC_KEEPALIVE_TIMEOUT_MS = process.env.GRPC_KEEPALIVE_TIMEOUT_MS || '5000';
process.env.GRPC_KEEPALIVE_PERMIT_WITHOUT_CALLS = process.env.GRPC_KEEPALIVE_PERMIT_WITHOUT_CALLS || '1';
process.env.GRPC_HTTP2_MIN_PING_INTERVAL_WITHOUT_DATA_MS = process.env.GRPC_HTTP2_MIN_PING_INTERVAL_WITHOUT_DATA_MS || '5000';

import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { RedactingLogger } from './utils/redacting-logger';
import { ValidationPipe } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import * as admin from 'firebase-admin';
import { json, urlencoded } from 'express';

function initializeFirebase() {
  if (admin.apps.length) return;

  const serviceAccountEnv = process.env.FIREBASE_SERVICE_ACCOUNT_JSON || process.env.GOOGLE_APPLICATION_CREDENTIALS;

  // ── Pre-flight: print what credential source we found ─────────────────────
  if (!serviceAccountEnv) {
    const hasIndividualCreds = !!(process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PRIVATE_KEY);
    console.warn(
      '⚠️  FIREBASE_SERVICE_ACCOUNT_JSON is not set.' +
      (hasIndividualCreds
        ? ' Will try FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY.'
        : ' No Firebase credentials found — Firestore calls will fail.\n' +
          '   FIX: In the Render dashboard → Environment, add a secret:\n' +
          '   Key: FIREBASE_SERVICE_ACCOUNT_JSON\n' +
          '   Value: paste the full contents of your Firebase service account JSON\n' +
          '   (Download from Firebase Console → Project Settings → Service Accounts → Generate new private key)')
    );
  } else {
    const preview = serviceAccountEnv.trim().slice(0, 40).replace(/\n/g, '');
    console.log(`[Firebase] Credential env var detected (preview: ${preview}…)`);
  }

  try {
    // Case 1: env var contains a raw JSON string (production on Render or ADC JSON)
    if (serviceAccountEnv && serviceAccountEnv.trim().startsWith('{')) {
      try {
        const serviceAccountObj = JSON.parse(serviceAccountEnv);

        if (serviceAccountObj.type === 'authorized_user' || serviceAccountObj.refresh_token) {
          const os = require('os');
          const path = require('path');
          const fs = require('fs');
          const tmpAdc = path.join(os.tmpdir(), 'gcp_adc_main.json');
          fs.writeFileSync(tmpAdc, JSON.stringify(serviceAccountObj));
          process.env.GOOGLE_APPLICATION_CREDENTIALS = tmpAdc;
          admin.initializeApp({
            credential: admin.credential.applicationDefault(),
            projectId: process.env.FIREBASE_PROJECT_ID || 'proptii-16946',
          });
          console.log('✅ Firebase Admin initialized from ADC OAuth2 credentials.');
          return;
        } else {
          // Standard service account JSON string with private_key
          if (!serviceAccountObj.project_id) {
            serviceAccountObj.project_id = process.env.FIREBASE_PROJECT_ID || 'proptii-16946';
          }
          admin.initializeApp({ credential: admin.credential.cert(serviceAccountObj) });
          console.log('✅ Firebase Admin initialized from service account JSON env var.');
          return;
        }
      } catch (parseErr: any) {
        console.error('❌ Failed to parse FIREBASE_SERVICE_ACCOUNT_JSON as JSON:', parseErr?.message);
      }
    }

    // Case 2: env var is a file path (local dev with a downloaded service account file)
    if (serviceAccountEnv && require('fs').existsSync(serviceAccountEnv)) {
      const serviceAccount = require(serviceAccountEnv);
      admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
      console.log('✅ Firebase Admin initialized from service account file:', serviceAccountEnv);

      return;
    }

    // Case 3: Individual credential env vars (FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY)
    const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
    const privateKey = process.env.FIREBASE_PRIVATE_KEY;
    const projectId = process.env.FIREBASE_PROJECT_ID || 'proptii-16946';
    if (clientEmail && privateKey) {
      admin.initializeApp({
        credential: admin.credential.cert({
          projectId,
          clientEmail,
          privateKey: privateKey.replace(/\\n/g, '\n'),
        }),
      });
      console.log('✅ Firebase Admin initialized from individual credential env vars.');
      return;
    }

    // Case 4: Project-ID only — read-only / emulator mode (no writes will work in prod without credentials)
    if (projectId) {
      admin.initializeApp({ projectId });
      console.log(`⚠️  Firebase Admin initialized with project ID only (${projectId}). Set FIREBASE_SERVICE_ACCOUNT_JSON in Render for full access.`);
    } else {
      admin.initializeApp({ projectId: 'proptii-16946' });
      console.log('⚠️  Firebase Admin initialized with hardcoded default project ID.');
    }
  } catch (e: any) {
    console.error('❌ Failed to initialize Firebase Admin SDK:', e?.message || e);
  } finally {
    if (admin.apps.length) {
      try {
        admin.firestore().settings({ ignoreUndefinedProperties: true });
      } catch (settingsErr: any) {
        // May already be initialized or configured
      }
    }
  }
}

async function bootstrap() {
  initializeFirebase();

  // Apply Firebase Storage CORS config on startup (idempotent — safe to run every time)
  try {
    const admin = await import('firebase-admin');
    const bucketName = process.env.FIREBASE_STORAGE_BUCKET || 'proptii-16946.firebasestorage.app';
    const bucket = admin.storage().bucket(bucketName);
    await bucket.setCorsConfiguration([
      {
        origin: [
          'http://localhost:5173',
          'http://localhost:5176',
          'http://localhost:3000',
          'https://proptii-frontend-pweq.onrender.com',
          'https://proptii-frontend.onrender.com',
          'https://proptii.co',
          'https://www.proptii.co',
        ],
        method: ['GET', 'HEAD', 'OPTIONS'],
        responseHeader: ['Content-Type', 'Content-Length', 'Content-Disposition', 'Authorization'],
        maxAgeSeconds: 3600,
      },
    ]);
    console.log('[Storage] CORS configuration applied to', bucketName);
  } catch (corsErr: any) {
    console.warn('[Storage] Could not apply CORS config (non-fatal):', corsErr?.message);
  }

  // Disable default body parser so we can set a custom payload limit
  const app = await NestFactory.create(AppModule, { bodyParser: false, logger: new RedactingLogger() });

  // Trust reverse proxy (Render / Cloudflare) so client IP is extracted correctly for rate limiting
  const expressApp = app.getHttpAdapter().getInstance();
  expressApp.set('trust proxy', 1);

  app.setGlobalPrefix('api');

  // ── Global ValidationPipe (Sprint 1.3 PRD requirement & Phase 4) ───────────
  // Validates all @Body() DTOs across every controller.
  // whitelist: true            — strips unknown fields from the body.
  // transform: true            — automatically coerces primitives to their DTO types.
  // forbidNonWhitelisted: true — rejects requests with unrecognized payload keys (HTTP 400).
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist:            true,
      transform:            true,
      forbidNonWhitelisted: true,
    }),
  );

  // ── Global Exception Filter (Phase 5 Observability) ───────────────────────
  const { AllExceptionsFilter } = require('./filters/all-exceptions.filter');
  app.useGlobalFilters(new AllExceptionsFilter());

  // ── CORS (Sprint 2.1 PRD requirement) ───────────────────────────────────
  // Explicit allowlist so the browser permits calls to:
  //   POST /api/search/classify   (classifier — Sprint 1.3)
  //   GET  /api/flags             (runtime flag — Sprint 2.1)
  //   All existing endpoints (unchanged behaviour)
  //
  // ALLOWED_ORIGINS env var: comma-separated list for production deployments.
  // Falls back to a wildcard in local dev (NODE_ENV !== 'production').
  const isProd = process.env.NODE_ENV === 'production' || !!process.env.RENDER_EXTERNAL_URL;
  const defaultOrigins = [
    'https://proptii.co',
    'https://www.proptii.co',
    'https://proptii-frontend.onrender.com',
    'http://localhost:5173',
    'http://localhost:5176',
    'http://localhost:3000',
    'http://127.0.0.1:5173',
    'http://127.0.0.1:5176',
    'http://127.0.0.1:3000',
  ];
  const envOrigins = process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(',').map(o => o.trim()).filter(Boolean)
    : [];
  const trustedOrigins = [...new Set([...defaultOrigins, ...envOrigins])];

  app.enableCors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      if (
        trustedOrigins.includes(origin) ||
        (isProd && /^https:\/\/proptii[a-z0-9-]*\.onrender\.com$/.test(origin)) ||
        (isProd && /\.onrender\.com$/.test(origin))
      ) {
        return callback(null, true);
      }
      if (!isProd && /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin)) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Requested-With',
      'Accept',
      'Origin',
      'Cache-Control',
      'Pragma',
      'X-CSRF-Token',
      'x-csrf-token',
      'X-Correlation-Id',
      'x-correlation-id',
      'X-Request-Id',
      'x-request-id',
    ],
    exposedHeaders: ['X-Correlation-Id'],
  });

  // ── Swagger API Documentation ─────────────────────────────────────────────
  const config = new DocumentBuilder()
    .setTitle('Proptii API')
    .setDescription('Consolidated Proptii v2 Backend API — complete endpoint requirements, schemas, and specifications')
    .setVersion('1.4')
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        name: 'Authorization',
        description: 'Enter Firebase ID Token / JWT Bearer token',
        in: 'header',
      },
      'bearer',
    )
    .addTag('Health', 'Health and system status endpoints')
    .addTag('Auth', 'Authentication and role assignment')
    .addTag('Users', 'User profile, public profile, and review management')
    .addTag('Properties', 'Native property catalog and search')
    .addTag('Saved Properties', 'User saved property lists and bookmarks')
    .addTag('Viewing Requests', 'Property viewing requests, statuses, and live SSE stream')
    .addTag('Referencing', 'Tenant referencing applications, section data, and guarantor workflows')
    .addTag('Contracts', 'Tenancy agreements, templates, and multipart signed contract email dispatch')
    .addTag('Communication', 'Conversations, real-time messaging, and attachments')
    .addTag('Admin Dashboard', 'Customer metrics, accounts overview, and administrative notes')
    .addTag('Billing', 'Stripe checkout, customer portal, plans, and subscriptions')
    .addTag('Storage', 'Authenticated file upload to Cloud Storage')
    .addTag('Search & AI', 'Search query classification and structured intent extraction')
    .addTag('Property Facts', 'Government data intelligence, UPRN match, and facts pack')
    .addTag('Reports', 'Property fact pack and compliance reports generation')
    .addTag('Runtime Flags', 'Zero-deploy runtime feature flags')
    .addTag('Campaign Leads', 'Public landing page lead capture and HMAC session verification')
    .addTag('Landlords', 'Landlord and agent directory endpoints')
    .addTag('Property Selections', 'Property selection collections')
    .addTag('Homeowner', 'Homeowner maintenance and project management')
    .addTag('Alerts', 'Real-time user notification alerts and SSE stream')
    .addTag('Insights', 'Market and rental price trend insights')
    .addTag('Sheets', 'Waitlist and lead spreadsheet append endpoints')
    .build();

  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup('api/docs', app, document, {
    jsonDocumentUrl: 'api/docs-json',
    swaggerOptions: {
      persistAuthorization: true,
      displayRequestDuration: true,
    },
  });

  // Explicit fallback endpoint for raw OpenAPI JSON specification
  app.getHttpAdapter().get('/api/docs-json', (_req: any, res: any) => {
    res.json(document);
  });

  // ── Hand-authored comprehensive API reference (YAML) ─────────────────────
  // Serves the full api-reference.yaml at /api/docs-yaml (raw download)
  // and a Swagger UI viewer at /api/docs-full that reads from it.
  const fs = require('fs');
  const path = require('path');

  const yamlCandidates = [
    path.join(__dirname, 'docs', 'api-reference.yaml'),          // dist/docs/
    path.join(__dirname, '..', 'docs', 'api-reference.yaml'),   // project root /docs/
  ];
  const yamlPath = yamlCandidates.find(p => fs.existsSync(p));

  if (yamlPath) {
    // Raw YAML download
    app.getHttpAdapter().get('/api/docs-yaml', (_req: any, res: any) => {
      res.setHeader('Content-Type', 'application/yaml; charset=utf-8');
      res.setHeader('Content-Disposition', 'inline; filename="proptii-api-reference.yaml"');
      res.send(fs.readFileSync(yamlPath, 'utf8'));
    });

    // Swagger UI pointing at the YAML file — shareable interactive docs
    app.getHttpAdapter().get('/api/docs-full', (_req: any, res: any) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>Proptii API Reference</title>
  <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css"/>
  <style>
    body { margin: 0; background: #fafafa; }
    .swagger-ui .topbar { background: #136C9E; }
    .swagger-ui .topbar .download-url-wrapper { display: none; }
    .swagger-ui .info .title { color: #136C9E; }
  </style>
</head>
<body>
<div id="swagger-ui"></div>
<script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
<script>
  SwaggerUIBundle({
    url: '/api/docs-yaml',
    dom_id: '#swagger-ui',
    presets: [SwaggerUIBundle.presets.apis, SwaggerUIBundle.SwaggerUIStandalonePreset],
    layout: 'BaseLayout',
    persistAuthorization: true,
    displayRequestDuration: true,
    defaultModelsExpandDepth: 1,
    defaultModelExpandDepth: 2,
    tryItOutEnabled: true,
  });
</script>
</body>
</html>`);
    });

    console.log('📄 API reference YAML available at /api/docs-yaml');
    console.log('📖 Full API docs (Swagger UI) available at /api/docs-full');
  }

  // Raw body needed for Stripe webhook signature verification.
  // Must be registered BEFORE the json() body parser so /api/billing/webhook
  // receives a Buffer instead of a parsed object.
  expressApp.use(
    '/api/billing/webhook',
    (require('express') as typeof import('express')).raw({ type: 'application/json' }),
  );

  // Set safe body size limit (1mb max) to prevent memory exhaustion DoS
  app.use(json({ limit: '1mb' }));
  app.use(urlencoded({ extended: true, limit: '1mb' }));

  const port = process.env.PORT || 3002;
  await app.listen(port);
  console.log(`🚀 Proptii v2-backend running on port ${port}`);

  // ── Production Keep-Alive Ping Loop (prevents Render/Fly spin-down) ──────
  // Only runs when deployed — never locally. RENDER_EXTERNAL_URL is injected
  // automatically by Render; BACKEND_URL can be set manually on other hosts.
  const isProduction = process.env.NODE_ENV === 'production' || !!process.env.RENDER_EXTERNAL_URL;
  if (isProduction) {
    const keepAliveInterval = 4 * 60 * 1000; // 4 minutes
    const backendUrl = (process.env.BACKEND_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');

    setInterval(() => {
      try {
        const https = require('https');
        // /health is outside the /api prefix — lightweight, no auth, already
        // excluded from request logging by LoggingMiddleware
        https.get(`${backendUrl}/health`, (res: any) => {
          res.resume();
        }).on('error', () => {});
      } catch {}
    }, keepAliveInterval);

    console.log(`🏓 Keep-alive loop started → ${backendUrl}/health every 4 min`);
  }
}
bootstrap();

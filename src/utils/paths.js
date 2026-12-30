'use strict';

const os = require('os');
const path = require('path');

/**
 * Centralized runtime directory resolution:
 * - Honors explicit AWLAD_DATA_DIR / AWLAD_PROJECTS_DIR overrides (used by tests & custom hosts).
 * - Uses ephemeral /tmp on Vercel Serverless where the project root is read-only.
 * - Uses ./data and ./projects for normal local / persistent container deployments.
 */
const IS_SERVERLESS = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);

function getDataDir() {
  if (process.env.AWLAD_DATA_DIR) return path.resolve(process.env.AWLAD_DATA_DIR);
  if (IS_SERVERLESS) return path.join(os.tmpdir(), 'awlad-altaher', 'data');
  return path.join(process.cwd(), 'data');
}

function getProjectsDir() {
  if (process.env.AWLAD_PROJECTS_DIR) return path.resolve(process.env.AWLAD_PROJECTS_DIR);
  if (IS_SERVERLESS) return path.join(os.tmpdir(), 'awlad-altaher', 'projects');
  return path.join(process.cwd(), 'projects');
}

module.exports = {
  IS_SERVERLESS,
  getDataDir,
  getProjectsDir,
};

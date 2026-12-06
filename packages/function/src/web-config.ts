// Public Firebase config (the web config and the bridge's database id), shared by the function, the Mac app and the
// emulator tests. A dependency-free leaf module: the daemon compiles it into its own build, so it must import nothing.
// PROJECT_ID and WEB_CONFIG are the emulator suite's demo project, the values the Hosting emulator serves for it at
// /__/firebase/init.json, and the one place the demo id lives in code. An owner's real values are never edited in:
// the /authorize page reads its web config from the Hosting site's /__/firebase/init.json, and the production Mac app
// build (packages/daemon/scripts/build-app.mjs) fetches the deployed site's and writes them into its copy of this module.
export const PROJECT_ID = 'demo-imessage-fire-bridge';
export const WEB_CONFIG = {
  apiKey: 'fake-api-key',
  authDomain: `${PROJECT_ID}.firebaseapp.com`,
  projectId: PROJECT_ID,
};
// The database id must match firestore[0].database in firebase.json, which is the source the deploy reads.
export const BRIDGE_DATABASE_ID = 'bridge';
export const FIREBASE_CDN_VERSION = '13.4.0';

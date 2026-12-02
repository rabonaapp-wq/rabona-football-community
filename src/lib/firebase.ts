import { initializeApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider } from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';

export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();

export async function getFirebaseDb() {
  const { getFirestore } = await import('firebase/firestore/lite');
  return getFirestore(app, firebaseConfig.firestoreDatabaseId);
}

export async function getFirebaseStorage() {
  const { getStorage } = await import('firebase/storage');
  return getStorage(app);
}

export async function getFirebaseFunctions() {
  const { getFunctions } = await import('firebase/functions');
  return getFunctions(app, 'us-central1');
}

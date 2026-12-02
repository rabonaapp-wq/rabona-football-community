import { getFirestore } from 'firebase/firestore';
import { app } from './firebase';
import firebaseConfig from '../../firebase-applet-config.json';

export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);

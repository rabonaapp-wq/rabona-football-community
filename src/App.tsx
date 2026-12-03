import { lazy, Suspense, useState, useEffect } from 'react';
import { Navigation, PageId } from './components/Navigation';
import { useAuth } from './context/AuthContext';

const loadHomeFeed = () => import('./pages/HomeFeed').then((module) => ({ default: module.HomeFeed }));
const loadAcademiesPage = () => import('./pages/AcademiesPage').then((module) => ({ default: module.AcademiesPage }));
const loadAcademyDetailPage = () => import('./pages/AcademyDetailPage').then((module) => ({ default: module.AcademyDetailPage }));
const loadBookingsPage = () => import('./pages/BookingsPage').then((module) => ({ default: module.BookingsPage }));
const loadProfilePage = () => import('./pages/ProfilePage').then((module) => ({ default: module.ProfilePage }));
const loadNewPostPage = () => import('./pages/NewPostPage').then((module) => ({ default: module.NewPostPage }));
const loadAdminDashboard = () => import('./pages/AdminDashboard').then((module) => ({ default: module.AdminDashboard }));
const loadLoginPage = () => import('./pages/LoginPage').then((module) => ({ default: module.LoginPage }));
const loadSignupPage = () => import('./pages/SignupPage').then((module) => ({ default: module.SignupPage }));
const loadSettingsPage = () => import('./pages/SettingsPage').then((module) => ({ default: module.SettingsPage }));
const loadNotificationsPage = () => import('./pages/NotificationsPage').then((module) => ({ default: module.NotificationsPage }));
const MessagesPage = lazy(() => import('./pages/MessagesPage').then((module) => ({ default: module.MessagesPage })));
const loadStorePage = () => import('./pages/StorePage').then((module) => ({ default: module.StorePage }));
const loadDemoCheckoutPage = () => import('./pages/DemoCheckoutPage').then((module) => ({ default: module.DemoCheckoutPage }));

const HomeFeed = lazy(loadHomeFeed);
const AcademiesPage = lazy(loadAcademiesPage);
const AcademyDetailPage = lazy(loadAcademyDetailPage);
const BookingsPage = lazy(loadBookingsPage);
const ProfilePage = lazy(loadProfilePage);
const NewPostPage = lazy(loadNewPostPage);
const AdminDashboard = lazy(loadAdminDashboard);
const LoginPage = lazy(loadLoginPage);
const SignupPage = lazy(loadSignupPage);
const SettingsPage = lazy(loadSettingsPage);
const NotificationsPage = lazy(loadNotificationsPage);
const StorePage = lazy(loadStorePage);
const DemoCheckoutPage = lazy(loadDemoCheckoutPage);

// Start fetching the most likely landing bundles immediately in parallel with auth
void loadLoginPage();
if (localStorage.getItem('rabona_user')) {
  void loadHomeFeed();
}

export default function App() {
  const { currentUser, userProfile, isAdmin, isAcademyOwner, loading } = useAuth();
  const [currentPage, setCurrentPage] = useState<PageId>('login');
  const [pageParams, setPageParams] = useState<Record<string, any>>({});
  const [globalSearch, setGlobalSearch] = useState('');

  // Idle-prefetch primary navigation tabs once signed in so tab switches feel instant
  useEffect(() => {
    if (!currentUser || !userProfile?.isRegistered) return;
    const prefetchMainTabs = () => {
      void loadHomeFeed();
      void loadAcademiesPage();
      void loadBookingsPage();
      void loadProfilePage();
      void loadStorePage();
      void loadNewPostPage();
    };
    const w = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (w.requestIdleCallback) {
      const idleId = w.requestIdleCallback(prefetchMainTabs, { timeout: 1500 });
      return () => w.cancelIdleCallback?.(idleId);
    }
    const timerId = window.setTimeout(prefetchMainTabs, 400);
    return () => window.clearTimeout(timerId);
  }, [currentUser, userProfile?.isRegistered]);

  // Handle URL hash or params
  useEffect(() => {
    const handleUrlChange = () => {
      const hash = window.location.hash.replace('#', '');
      const params = new URLSearchParams(window.location.search);
      const academyId = params.get('id');
      const subscribe = params.get('subscribe') === 'true';

      if (academyId !== null) {
        setCurrentPage('academy');
        setPageParams({ id: academyId, subscribe });
        return;
      }

      if (hash === 'orders') {
        setCurrentPage('store');
        setPageParams({ openOrders: true });
        return;
      }

      if (
        [
          'home',
          'store',
          'academies',
          'academy',
          'bookings',
          'profile',
          'new-post',
          'admin',
          'login',
          'signup',
          'settings',
          'notifications',
          'messages',
          'demo-checkout',
        ].includes(hash)
      ) {
        setCurrentPage(hash as PageId);
      }
    };

    handleUrlChange();
    window.addEventListener('hashchange', handleUrlChange);
    return () => window.removeEventListener('hashchange', handleUrlChange);
  }, []);

  // Strict Auth Gate: If not logged in and not loading, direct to login window unless user is in signup flow
  useEffect(() => {
    if (!loading) {
      if (!currentUser) {
        if (currentPage !== 'signup') {
          setCurrentPage('login');
          window.location.hash = 'login';
        }
      } else {
        // Existing accounts go home after their profile has been loaded.
        // New Google accounts stay on signup until they complete onboarding.
        if (currentPage === 'login' && userProfile?.isRegistered) {
          setCurrentPage('home');
          window.location.hash = 'home';
        }
      }
    }
  }, [currentUser, userProfile, loading, currentPage]);

  const isAuthPage = currentPage === 'login' || currentPage === 'signup';

  useEffect(() => {
    if (isAuthPage) {
      document.body.classList.add('auth-mode');
    } else {
      document.body.classList.remove('auth-mode');
    }
  }, [isAuthPage]);

  const navigateTo = (page: PageId, params?: Record<string, any>) => {
    // Prevent navigating away from login/signup if unauthenticated
    if (!currentUser && page !== 'login' && page !== 'signup') {
      setCurrentPage('login');
      window.location.hash = 'login';
      return;
    }
    if (page === 'admin' && !isAdmin && !isAcademyOwner) {
      setCurrentPage('home');
      window.location.hash = 'home';
      return;
    }
    setCurrentPage(page);
    setPageParams(params || {});
    window.location.hash = page;
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  if (loading) {
    return (
      <div
        style={{
          display: 'flex',
          width: '100%',
          minHeight: '100vh',
          background: 'var(--black)',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <img
          src="/images/logo.png"
          alt="Rabona"
          style={{ width: '90px', height: 'auto', opacity: 0.8 }}
          onError={(e) => {
            (e.currentTarget as HTMLElement).style.display = 'none';
          }}
        />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[var(--black)] text-[var(--white)] selection:bg-[var(--green)]/30">
      {/* Navigation Shell only shown when authenticated and not on login/signup */}
      <Navigation
        currentPage={currentPage}
        onNavigate={navigateTo}
        searchQuery={globalSearch}
        onSearchChange={(q) => {
          setGlobalSearch(q);
          if (currentPage !== 'academies' && q.trim()) {
            navigateTo('academies');
          }
        }}
      />

      {/* Main Page View */}
      <main className="app-content relative">
        <Suspense
          fallback={(
            <div
              role="status"
              aria-live="polite"
              style={{ minHeight: '55vh', display: 'grid', placeItems: 'center', color: 'var(--muted, #8995a2)' }}
            >
              جاري تحميل الصفحة...
            </div>
          )}
        >
          {currentPage === 'home' && <HomeFeed onNavigate={navigateTo} />}
          {currentPage === 'store' && (
            <StorePage
              onNavigate={navigateTo}
              openCartInitially={pageParams.openCart}
              openOrdersInitially={pageParams.openOrders}
            />
          )}
          {currentPage === 'academies' && (
            <AcademiesPage onNavigate={navigateTo} initialQuery={globalSearch} />
          )}
          {currentPage === 'academy' && (
            <AcademyDetailPage
              academyId={pageParams.id ?? 0}
              autoSubscribe={pageParams.subscribe ?? false}
              onNavigate={navigateTo}
            />
          )}
          {currentPage === 'bookings' && <BookingsPage onNavigate={navigateTo} />}
          {currentPage === 'profile' && (
            <ProfilePage onNavigate={navigateTo} viewUid={pageParams.uid} />
          )}
          {currentPage === 'new-post' && <NewPostPage onNavigate={navigateTo} />}
          {currentPage === 'admin' && <AdminDashboard onNavigate={navigateTo} />}
          {currentPage === 'login' && <LoginPage onNavigate={navigateTo} />}
          {currentPage === 'signup' && (
            <SignupPage
              onNavigate={navigateTo}
              initialAccountType={pageParams.accountType}
            />
          )}
          {currentPage === 'settings' && <SettingsPage onNavigate={navigateTo} />}
          {currentPage === 'notifications' && (
            <NotificationsPage onNavigate={navigateTo} />
          )}
          {currentPage === 'messages' && (
            <MessagesPage conversationId={pageParams.conversationId} />
          )}
          {currentPage === 'demo-checkout' && (
            <DemoCheckoutPage
              onNavigate={navigateTo}
              academyName={pageParams.academyName || 'أكاديمية'}
              planName={pageParams.planName || 'اشتراك'}
              amount={Number(pageParams.amount) || 0}
            />
          )}
        </Suspense>
      </main>
    </div>
  );
}

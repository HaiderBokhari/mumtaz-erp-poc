import type { ReactNode } from 'react'
import { Navigate, Route, Routes, useLocation } from 'react-router-dom'
import Layout from './components/Layout'
import { useAuth, PTC_PATHS } from './context/AuthContext'
import AccountingPage from './pages/AccountingPage'
import CatalogPage from './pages/CatalogPage'
import CompanyVsActualPage from './pages/CompanyVsActualPage'
import DashboardPage from './pages/DashboardPage'
import TargetsPage from './pages/TargetsPage'
import HRPage from './pages/HRPage'
import LoginPage from './pages/LoginPage'
import PayoutPage from './pages/PayoutPage'
import SD20Page from './pages/SD20Page'
import GodownSheetPage from './pages/GodownSheetPage'
import RTMPage from './pages/RTMPage'
import WholesalePage from './pages/WholesalePage'
import UsersPage from './pages/UsersPage'
import AccountPage from './pages/AccountPage'
import PtcDashboardPage from './pages/PtcDashboardPage'
import ScorecardPage from './pages/ScorecardPage'
import SapBalancePage from './pages/SapBalancePage'
import PurchaseOrdersPage from './pages/PurchaseOrdersPage'
import SalesEntryPage from './pages/SalesEntryPage'
import SalesOrdersPage from './pages/SalesOrdersPage'
import SettlementsPage from './pages/SettlementsPage'
import ShopsPage from './pages/ShopsPage'
import WarehousesPage from './pages/WarehousesPage'

function HomePage() {
  const { isPtc } = useAuth()
  return isPtc ? <PtcDashboardPage /> : <DashboardPage />
}

function PrivateRoute({ children }: { children: ReactNode }) {
  const { me, loading, isPtc } = useAuth()
  const location = useLocation()
  if (loading) return <div className="min-h-screen flex items-center justify-center text-slate-400">Loading...</div>
  if (!me) return <Navigate to="/login" replace />
  // A temporary password (new user / admin reset) must be replaced before anything else.
  if (me.profile?.must_change_password && location.pathname !== '/account') return <Navigate to="/account" replace />
  if (isPtc && !PTC_PATHS.includes(location.pathname)) return <Navigate to="/" replace />
  return <Layout>{children}</Layout>
}

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/" element={<PrivateRoute><HomePage /></PrivateRoute>} />
      <Route path="/company-vs-actual" element={<PrivateRoute><CompanyVsActualPage /></PrivateRoute>} />
      <Route path="/sales-entry" element={<PrivateRoute><SalesEntryPage /></PrivateRoute>} />
      <Route path="/settlements" element={<PrivateRoute><SettlementsPage /></PrivateRoute>} />
      <Route path="/dr-payout" element={<PrivateRoute><PayoutPage /></PrivateRoute>} />
      <Route path="/sd20" element={<PrivateRoute><SD20Page /></PrivateRoute>} />
      <Route path="/godown-sheet" element={<PrivateRoute><GodownSheetPage /></PrivateRoute>} />
      <Route path="/rtm" element={<PrivateRoute><RTMPage /></PrivateRoute>} />
      <Route path="/wholesale" element={<PrivateRoute><WholesalePage /></PrivateRoute>} />
      <Route path="/users" element={<PrivateRoute><UsersPage /></PrivateRoute>} />
      <Route path="/account" element={<PrivateRoute><AccountPage /></PrivateRoute>} />
      <Route path="/scorecard" element={<PrivateRoute><ScorecardPage /></PrivateRoute>} />
      <Route path="/sap-balance" element={<PrivateRoute><SapBalancePage /></PrivateRoute>} />
      <Route path="/catalog" element={<PrivateRoute><CatalogPage /></PrivateRoute>} />
      <Route path="/warehouses" element={<PrivateRoute><WarehousesPage /></PrivateRoute>} />
      <Route path="/purchase-orders" element={<PrivateRoute><PurchaseOrdersPage /></PrivateRoute>} />
      <Route path="/shops" element={<PrivateRoute><ShopsPage /></PrivateRoute>} />
      <Route path="/sales-orders" element={<PrivateRoute><SalesOrdersPage /></PrivateRoute>} />
      <Route path="/accounting" element={<PrivateRoute><AccountingPage /></PrivateRoute>} />
      <Route path="/hr" element={<PrivateRoute><HRPage /></PrivateRoute>} />
      <Route path="/targets" element={<PrivateRoute><TargetsPage /></PrivateRoute>} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  )
}

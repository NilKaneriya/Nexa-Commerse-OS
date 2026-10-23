import { Navigate, Route, Routes } from 'react-router-dom';
import { useAuth } from './auth';
import { AppShell } from './components/AppShell';
import { PageSkeleton } from './components/Feedback';
import { Approvals } from './pages/Approvals';
import { Audiences } from './pages/Audiences';
import { Automation } from './pages/Automation';
import { CampaignDetailPage } from './pages/CampaignDetail';
import { CampaignPlanner } from './pages/CampaignPlanner';
import { Campaigns } from './pages/Campaigns';
import { ContentCreatives } from './pages/ContentCreatives';
import { ComplaintDetail } from './pages/ComplaintDetail';
import { Compare } from './pages/Compare';
import { Fulfilment } from './pages/Fulfilment';
import { FollowUps } from './pages/FollowUps';
import { Inbox } from './pages/Inbox';
import { Integrations } from './pages/Integrations';
import { Inventory } from './pages/Inventory';
import { LeadDetail } from './pages/LeadDetail';
import { Leads } from './pages/Leads';
import { ImportQuotes } from './pages/ImportQuotes';
import { Login } from './pages/Login';
import { MarketingReport } from './pages/MarketingReport';
import { Operations } from './pages/Operations';
import { OrderDetail } from './pages/OrderDetail';
import { OrderForm } from './pages/OrderForm';
import { Orders } from './pages/Orders';
import { Overview } from './pages/Overview';
import { ProductDetailPage } from './pages/ProductDetail';
import { Products } from './pages/Products';
import { QuoteComparison } from './pages/QuoteComparison';
import { SalesReport } from './pages/SalesReport';
import { SeoKeywords } from './pages/SeoKeywords';
import { SocialCalendar } from './pages/SocialCalendar';
import { ReturnDetail } from './pages/ReturnDetail';
import { Returns } from './pages/Returns';
import { SettingsPage } from './pages/Settings';
import { Suppliers } from './pages/Suppliers';

export function App() {
  const { me, workspace, ready, logout } = useAuth();
  if (!ready) return <div className="pad" style={{ maxWidth: 720, margin: '4rem auto' }}><PageSkeleton /></div>;
  if (!me) return <Login />;
  if (!workspace) {
    return (
      <div className="pad">
        <p>Your account is not a member of any workspace. Ask an owner to add you.</p>
        <button onClick={logout}>Sign out</button>
      </div>
    );
  }

  return (
    <AppShell>
      <Routes>
        <Route path="/" element={<Overview />} />
        <Route path="/products" element={<Products />} />
        <Route path="/products/compare" element={<Compare />} />
        <Route path="/products/import" element={<ImportQuotes />} />
        <Route path="/products/:id" element={<ProductDetailPage />} />
        <Route path="/suppliers" element={<Suppliers />} />
        <Route path="/suppliers/quotes" element={<QuoteComparison />} />
        <Route path="/leads" element={<Leads />} />
        <Route path="/leads/:id" element={<LeadDetail />} />
        <Route path="/inbox" element={<Inbox />} />
        <Route path="/follow-ups" element={<FollowUps />} />
        <Route path="/campaigns" element={<Campaigns />} />
        <Route path="/campaigns/plan" element={<CampaignPlanner />} />
        <Route path="/campaigns/:id" element={<CampaignDetailPage />} />
        <Route path="/audiences" element={<Audiences />} />
        <Route path="/marketing" element={<MarketingReport />} />
        <Route path="/marketing/approvals" element={<Approvals />} />
        <Route path="/marketing/content" element={<ContentCreatives />} />
        <Route path="/marketing/seo" element={<SeoKeywords />} />
        <Route path="/marketing/social" element={<SocialCalendar />} />
        <Route path="/sales/report" element={<SalesReport />} />
        <Route path="/integrations" element={<Integrations />} />
        <Route path="/orders" element={<Orders />} />
        <Route path="/orders/new" element={<OrderForm />} />
        <Route path="/orders/:id" element={<OrderDetail />} />
        <Route path="/orders/:id/edit" element={<OrderForm />} />
        <Route path="/fulfilment" element={<Fulfilment />} />
        <Route path="/inventory" element={<Inventory />} />
        <Route path="/returns" element={<Returns />} />
        <Route path="/returns/:id" element={<ReturnDetail />} />
        <Route path="/complaints/:id" element={<ComplaintDetail />} />
        <Route path="/operations" element={<Operations />} />
        <Route path="/automation" element={<Automation />} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </AppShell>
  );
}

import { useEffect, useState, type JSX } from 'react'

import { AppShell } from './components/app-shell'
import { WalletProvider } from './components/wallet-provider'
import { ActivityPage } from './pages/activity-page'
import { AdminPage } from './pages/admin-page'
import { BalancePage } from './pages/balance-page'
import { BridgePage } from './pages/bridge-page'
import { CompliancePage } from './pages/compliance-page'
import { LandingPage } from './pages/landing-page'
import { LiquidityPage } from './pages/liquidity-page'
import { PrivacyPage } from './pages/privacy-page'

export type PageId =
  | 'landing'
  | 'bridge'
  | 'balance'
  | 'liquidity'
  | 'activity'
  | 'privacy'
  | 'compliance'
  | 'admin'
export type Theme = 'dark' | 'light'

const THEME_KEY = 'zkross-theme'

const pages: Record<Exclude<PageId, 'landing'>, () => JSX.Element> = {
  bridge: BridgePage,
  balance: BalancePage,
  liquidity: LiquidityPage,
  activity: ActivityPage,
  privacy: PrivacyPage,
  compliance: CompliancePage,
  admin: AdminPage,
}

function App() {
  const [activePage, setActivePage] = useState<PageId>('landing')
  const [theme, setTheme] = useState<Theme>(() => {
    const storedTheme = window.localStorage.getItem(THEME_KEY)
    return storedTheme === 'light' ? 'light' : 'dark'
  })

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    window.localStorage.setItem(THEME_KEY, theme)
  }, [theme])

  const navigate = (page: PageId) => {
    setActivePage(page)
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  const ActivePage = activePage === 'landing' ? null : pages[activePage]

  return (
    <WalletProvider>
      <AppShell
        activePage={activePage}
        onNavigate={navigate}
        theme={theme}
        onThemeChange={setTheme}
      >
        {ActivePage ? <ActivePage key={activePage} /> : <LandingPage onNavigate={navigate} />}
      </AppShell>
    </WalletProvider>
  )
}

export default App

import { Route, Routes } from 'react-router-dom'
import Home from './pages/Home.jsx'
import Camera from './pages/Camera.jsx'
import ScrumPoker from './pages/ScrumPoker.jsx'
import SvgOutline from './pages/SvgOutline.jsx'
import AdminDeploy from './pages/AdminDeploy.jsx'

export default function App() {
  return (
    <div className="app">
      <main className="main">
        <Routes>
          <Route path="/" element={<Home />} />
          <Route path="/camera" element={<Camera />} />
          <Route path="/scrum-poker" element={<ScrumPoker />} />
          <Route path="/svg-outline" element={<SvgOutline />} />
          <Route path="/admin" element={<AdminDeploy />} />
        </Routes>
      </main>
    </div>
  )
}

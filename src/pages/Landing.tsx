import Header from "../components/landing/Header";
import Hero from "../components/landing/Hero";
import Features from "../components/landing/Features";
import InstallCta from "../components/landing/InstallCta";
import Footer from "../components/landing/Footer";
import "../components/landing/landing.css";

export default function Landing() {
  return (
    <div className="wa">
      <Header />
      <main>
        <Hero />
        <Features />
        <InstallCta />
      </main>
      <Footer />
    </div>
  );
}

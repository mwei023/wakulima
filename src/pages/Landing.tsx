import Header from "../components/landing/Header";
import Hero from "../components/landing/Hero";
import Features from "../components/landing/Features";
import InstallCta from "../components/landing/InstallCta";
import Footer from "../components/landing/Footer";
import { useEffect, useState } from "react";
import { getBusinessInfo, type BusinessInfo } from "@/lib/settings";
import { DEFAULT_BUSINESS_INFO } from "@/lib/settingsDefaults";
import "../components/landing/landing.css";

export default function Landing() {
  const [businessInfo, setBusinessInfo] = useState<BusinessInfo>(DEFAULT_BUSINESS_INFO);

  useEffect(() => {
    void getBusinessInfo().then(setBusinessInfo);
  }, []);

  return (
    <div className="wa">
      <Header name={businessInfo.name} phone={businessInfo.phone} />
      <main>
        <Hero name={businessInfo.name} address={businessInfo.address} phone={businessInfo.phone} />
        <Features name={businessInfo.name} phone={businessInfo.phone} />
        <InstallCta />
      </main>
      <Footer name={businessInfo.name} address={businessInfo.address} phone={businessInfo.phone} />
    </div>
  );
}

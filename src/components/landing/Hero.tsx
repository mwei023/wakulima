import { whatsapp, directions } from "./content";

export default function Hero({ name, address, phone }: { name: string; address: string; phone: string }) {
  const town = address.split(",")[0]?.trim() || "Kiserian";

  return (
    <section className="wa-hero">
      <div className="wa-wrap">
        <h1>Farm inputs and vet supplies in {town}</h1>
        <p>Ask what is in stock before you travel.</p>
        <a className="wa-btn" href={whatsapp("", name, phone)}>Order on WhatsApp</a>
        <a className="wa-btn wa-ghost" href={directions(address, name)}>Get directions</a>
      </div>
    </section>
  );
}

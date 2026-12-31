import { SHOP, whatsapp, directions } from "./content";

export default function Hero() {
  return (
    <section className="wa-hero">
      <div className="wa-wrap">
        <h1>Farm inputs and vet supplies in {SHOP.town}</h1>
        <p>Ask what is in stock before you travel.</p>
        <a className="wa-btn" href={whatsapp()}>Order on WhatsApp</a>
        <a className="wa-btn wa-ghost" href={directions}>Get directions</a>
      </div>
    </section>
  );
}

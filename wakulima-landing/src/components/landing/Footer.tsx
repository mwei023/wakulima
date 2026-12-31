import { SHOP, directions } from "./content";

export default function Footer() {
  return (
    <footer className="wa-foot">
      <div className="wa-wrap">
        <h2>Visit us</h2>
        <p>{SHOP.landmark}<br />{SHOP.hours}<br />+{SHOP.phone}</p>
        <a href={directions}>Get directions</a>
        <p>Use all products as labelled, or as your vet or agronomist advises.</p>
      </div>
    </footer>
  );
}

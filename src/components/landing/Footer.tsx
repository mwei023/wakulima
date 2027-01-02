import { directions } from "./content";

export default function Footer({ name, address, phone }: { name: string; address: string; phone: string }) {
  return (
    <footer className="wa-foot">
      <div className="wa-wrap">
        <h2>Visit us</h2>
        <p>{address}<br />Mon to Sat, 8am to 6pm<br />{phone}</p>
        <a href={directions(address, name)}>Get directions</a>
        <p>Use all products as labelled, or as your vet or agronomist advises.</p>
      </div>
    </footer>
  );
}

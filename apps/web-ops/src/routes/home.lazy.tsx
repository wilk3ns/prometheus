import { createLazyRoute } from '@tanstack/react-router';
import styles from '../shell.module.css';

export const Route = createLazyRoute('/')({ component: Home });

function Home() {
  return <main id="main" class={styles.main} data-route="home" />;
}
